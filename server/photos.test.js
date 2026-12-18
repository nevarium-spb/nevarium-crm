// @vitest-environment node
// Фото объекта из формы заявки сайта Визора (задание сайта 2026-10-16, часть Б; ADR-022).
// Хранилище подставное, в памяти: настоящий S3 в тестах не нужен — подпись запросов проверяется отдельно.
import fs from 'node:fs'
import { newDb } from 'pg-mem'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from './app.js'
import { hashPassword, resetThrottle } from './auth.js'
import { now } from './db.js'
import { PHOTO_MAX_BYTES, createS3, sniffImage } from './photos.js'
import { checkS3, describeS3Config, explainS3Error } from './test-s3.js'
import { checkMax, checkTelegram, describeNotifyConfig, discoverMaxChats, discoverTelegramChats } from './test-notify.js'
import { channelError, sendMax, sendTelegram } from './telegram.js'

const JPEG_HEAD = [0xff, 0xd8, 0xff, 0xe0]
const jpeg = (n = 64, fill = 7) => Buffer.concat([Buffer.from(JPEG_HEAD), Buffer.alloc(n - 4, fill)])
const png = () => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, 1)])
const webp = () => Buffer.concat([Buffer.from('RIFF'), Buffer.from([1, 2, 3, 4]), Buffer.from('WEBP'), Buffer.alloc(16, 1)])
const heic = (brand = 'heic') => Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftyp'), Buffer.from(brand), Buffer.alloc(16, 1)])

function fakeS3() {
  const store = new Map()
  const s3 = {
    configured: true, store, failPut: false, failDel: false,
    async put(key, body, mime) { if (s3.failPut) throw Object.assign(new Error('full'), { code: 'HTTP_507' }); store.set(key, { body, mime }) },
    async get(key) { return store.get(key)?.body ?? null },
    async del(key) { if (s3.failDel) throw Object.assign(new Error('down'), { code: 'ECONNECTION' }); store.delete(key) },
  }
  return s3
}

let app, cookie, s3

async function boot({ s3: custom } = {}) {
  resetThrottle()
  s3 = custom ?? fakeS3()
  const pool = new (newDb().adapters.createPg()).Pool()
  app = await buildApp({ dbConfig: pool, secure: false, s3, photoLimitBytes: 1024 * 1024 * 1024 })
  await app.db.prepare('INSERT INTO users (name,email,password_hash,role,created_at) VALUES (?,?,?,?,?)')
    .run('Владелец', 'owner@example.ru', await hashPassword('password123'), 'admin', now())
  await app.ready()
  const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'owner@example.ru', password: 'password123' } })
  cookie = res.headers['set-cookie']
}
beforeEach(() => boot())
afterEach(async () => { await app?.close?.() })

const one = (sql, ...a) => app.db.prepare(sql).get(...a)
const all = (sql, ...a) => app.db.prepare(sql).all(...a)
const count = async (table) => Number((await one(`SELECT COUNT(*) c FROM ${table}`)).c)
const crm = (method, url, payload) => app.inject({ method, url, payload, headers: { cookie } })
let seq = 0
const lead = (body = {}) => {
  const request_id = body.request_id ?? `req-${++seq}`
  return app.inject({ method: 'POST', url: '/api/leads', payload: { project: 'nevarium-vizor', name: `Клиент ${seq}`, contact: `+7900${String(1000000 + seq)}`, task: 'Проверка', request_id, ...body } }).then((r) => ({ r, request_id }))
}
const photo = (request_id, buf, { idx = 0, type = 'image/jpeg', name = 'IMG 1.jpg', headers = {} } = {}) =>
  app.inject({ method: 'POST', url: `/api/leads/${request_id}/photos`, payload: buf, headers: { 'content-type': type, 'x-photo-index': String(idx), 'x-file-name': encodeURIComponent(name), 'idempotency-key': `${request_id}:${idx}`, ...headers } })

// server/index.js (прод-вход) в тестах не запускается — ему нужен настоящий Postgres. Один раз это стоило сорвавшегося
// деплоя: функцию вызвали, а импорт не добавили (ReferenceError при старте, платформа откатилась на прежнюю версию).
// Страховка: каждая функция, вызываемая отдельной строкой в index.js, обязана быть там импортирована или объявлена.
describe('server/index.js: все вызываемые функции импортированы', () => {
  it('нет вызова без импорта и без объявления; запуск фоновых задач — ровно по одному разу', () => {
    const src = fs.readFileSync(new URL('./index.js', import.meta.url), 'utf8')
    const imported = new Set([...src.matchAll(/import\s*\{([^}]+)\}/g)].flatMap((m) => m[1].split(',').map((s) => s.trim().split(/\s+as\s+/).pop())).filter(Boolean))
    const declared = new Set([...src.matchAll(/\b(?:const|let|var|function)\s+([A-Za-z_]\w*)/g)].map((m) => m[1]))
    const globals = new Set(['console', 'setInterval', 'setTimeout', 'clearInterval', 'clearTimeout', 'fetch'])
    const called = [...src.matchAll(/^\s*(?:await\s+)?([A-Za-z_]\w*)\(/gm)].map((m) => m[1])
    expect(called.length).toBeGreaterThan(3)
    const unknown = called.filter((n) => !imported.has(n) && !declared.has(n) && !globals.has(n))
    expect(unknown, `вызваны без импорта: ${unknown.join(', ')}`).toEqual([])
    for (const starter of ['startOutboxWorker', 'scheduleAuthHousekeeping', 'schedulePhotoHousekeeping', 'scheduleEntitlementReminders']) {
      expect(called.filter((n) => n === starter), `${starter} должен запускаться один раз`).toHaveLength(1)
    }
  })
})

describe('тип файла — по содержимому, а не по заголовку', () => {
  it('JPEG, PNG, WebP, HEIC/HEIF распознаются; текст и обрезок — нет', () => {
    expect(sniffImage(jpeg())).toEqual({ mime: 'image/jpeg', ext: 'jpg' })
    expect(sniffImage(png()).mime).toBe('image/png')
    expect(sniffImage(webp()).mime).toBe('image/webp')
    for (const b of ['heic', 'heix', 'hevc']) expect(sniffImage(heic(b)).mime).toBe('image/heic')
    for (const b of ['mif1', 'msf1']) expect(sniffImage(heic(b)).mime).toBe('image/heif')
    expect(sniffImage(heic('mp42'))).toBeNull()
    expect(sniffImage(Buffer.from('<?php echo 1; ?> not an image at all'))).toBeNull()
    expect(sniffImage(Buffer.from([0xff, 0xd8]))).toBeNull()
    expect(sniffImage('строка')).toBeNull()
  })
})

describe('клиент S3: запросы подписаны, секрет не уходит', () => {
  const env = { S3_ENDPOINT: 'https://s3.example.test/', S3_BUCKET: 'bkt', S3_REGION: 'ru-1', S3_ACCESS_KEY: 'AKIDTEST', S3_SECRET_KEY: 'very-secret-key' }
  const clock = () => new Date('2026-10-17T20:05:09.123Z')
  const recorder = (status = 200, body = Buffer.from('x')) => {
    const calls = []
    return { calls, fetchImpl: async (url, init) => { calls.push({ url: String(url), init }); return { ok: status < 400, status, arrayBuffer: async () => body } } }
  }

  it('PUT: path-style, хеш тела в заголовке, подпись для ru-1/s3, секрета в запросе нет', async () => {
    const rec = recorder()
    const s3c = createS3(env, { fetchImpl: rec.fetchImpl, clock })
    expect(s3c.configured).toBe(true)
    await s3c.put('abc.jpg', jpeg(100), 'image/jpeg')
    const { url, init } = rec.calls[0]
    expect(url).toBe('https://s3.example.test/bkt/abc.jpg')
    expect(init.method).toBe('PUT')
    expect(init.headers['X-Amz-Date']).toBe('20261017T200509Z')
    expect(init.headers['X-Amz-Content-Sha256']).toMatch(/^[0-9a-f]{64}$/)
    expect(init.headers.Authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIDTEST\/20261017\/ru-1\/s3\/aws4_request, SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/)
    expect(JSON.stringify(init.headers)).not.toContain('very-secret-key')
  })

  it('GET отдаёт байты, 404 — null; DELETE идемпотентен (404 — успех), другая ошибка — исключение', async () => {
    expect((await createS3(env, { fetchImpl: recorder(200, Buffer.from('data')).fetchImpl, clock }).get('k')).toString()).toBe('data')
    expect(await createS3(env, { fetchImpl: recorder(404).fetchImpl, clock }).get('k')).toBeNull()
    await createS3(env, { fetchImpl: recorder(404).fetchImpl, clock }).del('k')
    await expect(createS3(env, { fetchImpl: recorder(500).fetchImpl, clock }).del('k')).rejects.toMatchObject({ code: 'HTTP_500' })
    await expect(createS3(env, { fetchImpl: recorder(507).fetchImpl, clock }).put('k', jpeg(), 'image/jpeg')).rejects.toMatchObject({ code: 'HTTP_507' })
  })

  it('не настроено — configured=false и понятная ошибка', async () => {
    const s3c = createS3({})
    expect(s3c.configured).toBe(false)
    await expect(s3c.put('k', jpeg(), 'image/jpeg')).rejects.toMatchObject({ code: 'S3_NOT_CONFIGURED' })
  })
})

// Уведомления о заявках (MAX/Telegram): ошибка отправки обязана нести объяснение сервиса, а `npm run test-notify` —
// говорить по шагам, что не так. Раньше в журнале было только «MAX HTTP 400» — без причины.
describe('уведомления: понятные ошибки и test-notify', () => {
  const reply = (status, body) => ({ ok: status < 400, status, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)), json: async () => (typeof body === 'string' ? JSON.parse(body) : body) })
  const env = { MAX_BOT_TOKEN: 'max-secret-token', MAX_CHAT_ID: '-71234567890', TG_BOT_TOKEN: '123:tg-secret', TG_CHAT_ID: '-100555' }
  const route = (table) => async (url, init) => {
    const u = String(url)
    // По концу пути, а не по подстроке: «/me» входит в «/messages», и запрос попадал бы не в тот обработчик.
    const path = new URL(u).pathname
    const hit = Object.entries(table).find(([k]) => (k.endsWith('/') ? path.includes(k) : path.endsWith(k)))
    if (!hit) throw new Error(`неожиданный запрос: ${u}`)
    return typeof hit[1] === 'function' ? hit[1](u, init) : hit[1]
  }

  it('ошибка отправки: статус и текст ответа сервиса, без токена; длинный ответ обрезается', async () => {
    const e = await channelError('MAX', reply(400, '{"code":"proto.payload","message":"chat.not.found"}'))
    expect(e.message).toBe('MAX HTTP 400: {"code":"proto.payload","message":"chat.not.found"}')
    expect(e.status).toBe(400)
    expect((await channelError('MAX', reply(500, 'x'.repeat(5000)))).message.length).toBeLessThan(260)
    expect((await channelError('MAX', { status: 502, text: async () => { throw new Error('обрыв') } })).message).toBe('MAX HTTP 502')
    await expect(sendMax('текст', env, async () => reply(400, 'chat.not.found'))).rejects.toThrow('MAX HTTP 400: chat.not.found')
    await expect(sendTelegram('текст', env, async () => reply(400, '{"description":"chat not found"}'))).rejects.toThrow('chat not found')
    // токен в сообщение не попадает
    const err = await sendMax('текст', env, async () => reply(400, 'chat.not.found')).catch((x) => x)
    expect(err.message).not.toContain('max-secret-token')
  })

  it('настройки без секретов: только «задан» и длина', () => {
    const cfg = describeNotifyConfig(env)
    expect(cfg.max).toMatchObject({ tokenSet: true, tokenLength: 16, chatId: '-71234567890' })
    expect(JSON.stringify(cfg)).not.toContain('secret')
    expect(describeNotifyConfig({}).max.tokenSet).toBe(false)
  })

  it('MAX: всё в порядке — токен, чат, тестовое сообщение; в запросах токен только в заголовке', async () => {
    const calls = []
    const f = route({
      '/me': (u, i) => { calls.push(['me', i.headers.Authorization]); return reply(200, { first_name: 'Невариум', username: 'nevarium_bot', is_bot: true }) },
      '/chats/-71234567890': () => reply(200, { type: 'chat', status: 'active', title: 'Заявки', participants_count: 3 }),
      '/messages': (u, i) => { calls.push(['msg', u, JSON.parse(i.body)]); return reply(200, { message: {} }) },
    })
    const steps = await checkMax(env, f)
    expect(steps.map((s) => [s.name, s.ok])).toEqual([['настройки', true], ['токен бота', true], ['чат', true], ['тестовое сообщение', true]])
    expect(steps[1].info).toContain('@nevarium_bot')
    expect(steps[2].info).toContain('Заявки')
    expect(calls[0][1]).toBe('max-secret-token')
    expect(calls[1][1]).toContain('chat_id=-71234567890')
    expect(calls[1][1]).not.toContain('max-secret-token')
    expect(calls[1][2]).toMatchObject({ format: 'html' })
    expect(calls[1][2].text).not.toMatch(/\+7|@|ФИО/)
  })

  it('MAX: токен не принят (401) — остановка на этом шаге с подсказкой', async () => {
    const steps = await checkMax(env, route({ '/me': reply(401, '{"message":"Invalid access_token"}') }))
    expect(steps.map((s) => [s.name, s.ok])).toEqual([['настройки', true], ['токен бота', false]])
    expect(steps[1].hint).toContain('MAX_BOT_TOKEN')
  })

  it('MAX: чат не найден — понятная причина и подсказка про добавление бота; сообщение не отправляется', async () => {
    let sent = false
    const f = route({ '/me': reply(200, { first_name: 'Б' }), '/chats/': reply(400, '{"code":"chat.not.found"}'), '/messages': () => { sent = true; return reply(200, {}) } })
    const steps = await checkMax(env, f)
    expect(steps.at(-1)).toMatchObject({ name: 'чат', ok: false })
    expect(steps.at(-1).error).toContain('chat.not.found')
    expect(steps.at(-1).hint).toContain('добавьте бота')
    expect(sent).toBe(false)
  })

  it('MAX: бота из чата убрали (status removed) — подсказка создать чат заново; чат активен, но сообщение отклонено — текст отказа', async () => {
    const removed = route({ '/me': reply(200, { first_name: 'Б' }), '/chats/': reply(200, { type: 'chat', status: 'removed', title: 'Старый' }) })
    const a = await checkMax(env, removed)
    expect(a.at(-1)).toMatchObject({ name: 'чат', ok: false })
    expect(a.at(-1).error).toContain('removed')
    const rejected = route({ '/me': reply(200, { first_name: 'Б' }), '/chats/': reply(200, { type: 'chat', status: 'active' }), '/messages': reply(400, '{"message":"text.invalid"}') })
    const b = await checkMax(env, rejected)
    expect(b.at(-1)).toMatchObject({ name: 'тестовое сообщение', ok: false })
    expect(b.at(-1).error).toContain('text.invalid')
  })

  it('MAX: не заданы настройки или chat_id не число — без единого запроса в сеть', async () => {
    const never = async () => { throw new Error('в сеть ходить не должны') }
    expect((await checkMax({}, never))[0].error).toContain('MAX_BOT_TOKEN, MAX_CHAT_ID')
    expect((await checkMax({ MAX_BOT_TOKEN: 't', MAX_CHAT_ID: 'https://max.ru/join/abc' }, never))[0].error).toContain('числом')
  })

  it('MAX: поиск chat_id в событиях бота — из bot_started, message_created, bot_added; текст сообщений не читается', async () => {
    const updates = {
      updates: [
        { update_type: 'bot_started', chat_id: 111222333, user: { user_id: 5, first_name: 'Секрет' } },
        { update_type: 'message_created', message: { recipient: { chat_id: 111222333, chat_type: 'dialog' }, sender: { first_name: 'Секрет' }, body: { text: 'очень личный текст' } } },
        { update_type: 'bot_added', chat_id: -71234567890, user: { user_id: 5 } },
        { update_type: 'message_callback', callback: { message: { recipient: { chat_id: 999 } } } },
        { update_type: 'bot_removed', chat_id: 'не число' },
      ],
    }
    const calls = []
    const res = await discoverMaxChats({ MAX_BOT_TOKEN: 'tok' }, async (url, init) => { calls.push([String(url), init.headers.Authorization]); return reply(200, updates) })
    expect(res.chats.map((c) => c.chatId).sort()).toEqual(['-71234567890', '111222333', '999'])
    expect(res.chats.find((c) => c.chatId === '111222333').via).toBe('bot_started, message_created')
    expect(JSON.stringify(res)).not.toMatch(/Секрет|личный текст/)
    expect(calls[0][0]).toContain('/updates?')
    expect(calls[0][0]).not.toContain('tok')
    expect(calls[0][1]).toBe('tok')
  })

  it('MAX: поиск chat_id — событий нет, токен не принят, токен не задан, обрыв связи', async () => {
    expect((await discoverMaxChats({ MAX_BOT_TOKEN: 't' }, async () => reply(200, { updates: [] }))).chats).toEqual([])
    expect((await discoverMaxChats({ MAX_BOT_TOKEN: 't' }, async () => reply(401, '{}'))).error).toContain('401')
    expect((await discoverMaxChats({}, async () => { throw new Error('нельзя') })).error).toContain('MAX_BOT_TOKEN')
    expect((await discoverMaxChats({ MAX_BOT_TOKEN: 't' }, async () => { throw new Error('обрыв') })).error).toContain('обрыв')
  })

  it('Telegram: поиск chat_id в событиях бота — личные имена и текст не попадают в вывод', async () => {
    const updates = {
      ok: true,
      result: [
        { update_id: 1, message: { chat: { id: 555111, type: 'private', first_name: 'Секрет' }, text: 'очень личный текст' } },
        { update_id: 2, my_chat_member: { chat: { id: -1009876, type: 'supergroup', title: 'Заявки' } } },
        { update_id: 3, message: { chat: { id: 555111, type: 'private', first_name: 'Секрет' }, text: 'ещё' } },
        { update_id: 4, message: { chat: { id: 'не число', type: 'private' } } },
      ],
    }
    const calls = []
    const res = await discoverTelegramChats({ TG_BOT_TOKEN: 'tok' }, async (url) => { calls.push(String(url)); return reply(200, updates) })
    expect(res.chats).toEqual([{ chatId: '555111', type: 'private', title: '' }, { chatId: '-1009876', type: 'supergroup', title: 'Заявки' }])
    expect(JSON.stringify(res)).not.toMatch(/Секрет|личный текст/)
    expect(calls[0]).toContain('/getUpdates')
    expect((await discoverTelegramChats({ TG_BOT_TOKEN: 't' }, async () => reply(200, { ok: true, result: [] }))).chats).toEqual([])
    expect((await discoverTelegramChats({ TG_BOT_TOKEN: 't' }, async () => reply(401, '{}'))).error).toContain('токен')
    expect((await discoverTelegramChats({}, async () => { throw new Error('нельзя') })).error).toContain('TG_BOT_TOKEN')
    expect((await discoverTelegramChats({ TG_BOT_TOKEN: 't' }, async () => { throw new Error('обрыв') })).error).toContain('обрыв')
  })

  it('Telegram: полный путь и отказ по чату', async () => {
    const ok = route({ '/getMe': reply(200, { result: { username: 'nv_bot' } }), '/getChat': reply(200, { result: { type: 'group', title: 'Заявки' } }), '/sendMessage': reply(200, { ok: true }) })
    expect((await checkTelegram(env, ok)).every((s) => s.ok)).toBe(true)
    const bad = route({ '/getMe': reply(200, { result: { username: 'nv_bot' } }), '/getChat': reply(400, '{"description":"Bad Request: chat not found"}') })
    const steps = await checkTelegram(env, bad)
    expect(steps.at(-1)).toMatchObject({ name: 'чат', ok: false })
    expect(steps.at(-1).error).toContain('chat not found')
    expect((await checkTelegram({}, async () => { throw new Error('нельзя') }))[0].error).toContain('TG_BOT_TOKEN, TG_CHAT_ID')
  })
})

describe('test-s3 (диагностика хранилища из консоли сервера)', () => {
  it('настройки без секретов: только «задан»', () => {
    const cfg = describeS3Config({ S3_ENDPOINT: 'https://s3.example.test', S3_BUCKET: 'bkt', S3_ACCESS_KEY: 'AKID', S3_SECRET_KEY: 'very-secret-key' })
    expect(cfg).toMatchObject({ endpoint: 'https://s3.example.test', bucket: 'bkt', region: 'ru-1', accessKeySet: true, secretSet: true, limitMb: 1024 })
    expect(JSON.stringify(cfg)).not.toContain('very-secret')
    expect(describeS3Config({}).accessKeySet).toBe(false)
  })

  it('проверка: запись, чтение, удаление; в бакете ничего не остаётся', async () => {
    const steps = await checkS3(s3)
    expect(steps.map((s) => [s.name, s.ok])).toEqual([['запись', true], ['чтение', true], ['удаление', true]])
    expect([...s3.store.keys()].filter((k) => !k.startsWith('acts/'))).toEqual([])
  })

  it('запись упала — дальше не идём; чтение подменено — ошибка, но удаление всё равно выполняется', async () => {
    s3.failPut = true
    const failed = await checkS3(s3)
    expect(failed).toHaveLength(1)
    expect(failed[0]).toMatchObject({ name: 'запись', ok: false })
    expect(explainS3Error(failed[0].err)).toContain('переполнен')
    s3.failPut = false
    s3.get = async () => Buffer.from('другое')
    const bad = await checkS3(s3)
    expect(bad.map((s) => [s.name, s.ok])).toEqual([['запись', true], ['чтение', false], ['удаление', true]])
    expect([...s3.store.keys()].filter((k) => !k.startsWith('acts/'))).toEqual([])
  })

  it('подсказки: доступ, бакет, связь, не настроено', () => {
    expect(explainS3Error({ code: 'HTTP_403' })).toContain('ключ')
    expect(explainS3Error({ code: 'HTTP_404' })).toContain('S3_BUCKET')
    expect(explainS3Error({ code: 'ETIMEDOUT' })).toContain('S3_ENDPOINT')
    expect(explainS3Error({ code: 'S3_NOT_CONFIGURED' })).toContain('S3_SECRET_KEY')
  })
})

describe('приём: POST /api/leads/{request_id}/photos', () => {
  it('204: файл в хранилище под случайным именем, в базе — описание; повтор того же номера — без второй копии', async () => {
    const { request_id } = await lead()
    const buf = jpeg(2048)
    expect((await photo(request_id, buf, { name: 'Кухня 1.jpg' })).statusCode).toBe(204)
    expect((await photo(request_id, buf, { name: 'Кухня 1.jpg' })).statusCode).toBe(204)
    expect(s3.store.size).toBe(1)
    const row = await one('SELECT * FROM lead_photos')
    expect(row).toMatchObject({ idx: 0, mime: 'image/jpeg', size: 2048, original_name: 'Кухня 1.jpg', request_id })
    expect(row.storage_key).toMatch(/^[0-9a-f]{48}\.jpg$/)
    expect(row.sha256).toMatch(/^[0-9a-f]{64}$/)
    expect(s3.store.get(row.storage_key).body.equals(buf)).toBe(true)
    const deal = await one('SELECT id, contact_id FROM deals')
    expect(row).toMatchObject({ deal_id: deal.id, contact_id: deal.contact_id })
  })

  it('все пять форматов принимаются, несколько фото с разными номерами', async () => {
    const { request_id } = await lead()
    const files = [[jpeg(), 'image/jpeg'], [png(), 'image/png'], [webp(), 'image/webp'], [heic('heic'), 'image/heic'], [heic('mif1'), 'image/heif']]
    for (const [i, [buf, type]] of files.entries()) expect((await photo(request_id, buf, { idx: i, type })).statusCode).toBe(204)
    expect((await all('SELECT mime FROM lead_photos ORDER BY idx')).map((r) => r.mime)).toEqual(['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif'])
  })

  it('415: Content-Type врёт — смотрим на содержимое', async () => {
    const { request_id } = await lead()
    const res = await photo(request_id, Buffer.from('<script>alert(1)</script> not really a picture'), { type: 'image/jpeg' })
    expect(res.statusCode).toBe(415)
    expect([...s3.store.keys()].filter((k) => !k.startsWith('acts/'))).toEqual([])
    expect((await photo(request_id, Buffer.alloc(0))).statusCode).toBe(415)
  })

  it('413: файл больше 15 МБ; ровно 15 МБ проходит', async () => {
    const { request_id } = await lead()
    expect((await photo(request_id, jpeg(PHOTO_MAX_BYTES + 1), { idx: 0 })).statusCode).toBe(413)
    expect((await photo(request_id, jpeg(16 * 1024 * 1024 + 10), { idx: 1 })).statusCode).toBe(413)
    expect((await photo(request_id, jpeg(PHOTO_MAX_BYTES), { idx: 2 })).statusCode).toBe(204)
    expect(s3.store.size).toBe(1)
  })

  it('409: номер 10 и дальше — уже 10 фото; десять фото принимаются', async () => {
    const { request_id } = await lead()
    for (let i = 0; i < 10; i++) expect((await photo(request_id, jpeg(64, i + 1), { idx: i })).statusCode, `фото ${i}`).toBe(204)
    expect((await photo(request_id, jpeg(), { idx: 10 })).statusCode).toBe(409)
    expect(await count('lead_photos')).toBe(10)
    expect((await photo(request_id, jpeg(), { idx: -1 })).statusCode).toBe(400)
    expect((await photo(request_id, jpeg(), { headers: { 'x-photo-index': 'abc' } })).statusCode).toBe(400)
  })

  it('404 одинаково: неизвестный request_id, чат, чужой проект, окно 60 минут истекло', async () => {
    expect((await photo('no-such-request', jpeg())).statusCode).toBe(404)
    const chat = await lead({ source: 'chat', detail: 'вопрос', transcript: 'Привет' })
    expect((await photo(chat.request_id, jpeg())).statusCode).toBe(404)
    const lab = await lead({ project: 'nevarium1' })
    expect((await photo(lab.request_id, jpeg())).statusCode).toBe(404)

    const old = await lead()
    expect((await photo(old.request_id, jpeg())).statusCode).toBe(204)
    await app.db.prepare('UPDATE lead_intake SET created_at = ? WHERE request_id = ?').run(new Date(Date.now() - 61 * 60_000).toISOString(), old.request_id)
    expect((await photo(old.request_id, jpeg(64, 2), { idx: 1 })).statusCode).toBe(404)
    expect(await count('lead_photos')).toBe(1)
  })

  it('404: заявка, помеченная «подозрительной» (много обращений с одного адреса), фото не принимает', async () => {
    for (let i = 0; i < 3; i++) await lead()
    const fourth = await lead()
    expect(Number((await one('SELECT COUNT(*) c FROM contacts WHERE suspicious = 1')).c)).toBe(1)
    expect((await photo(fourth.request_id, jpeg())).statusCode).toBe(404)
  })

  it('заявка без ключа идемпотентности окна прикрепления не получает', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/leads', payload: { project: 'nevarium-vizor', name: 'Без ключа', contact: '+79005550101' } })
    expect(res.statusCode).toBe(204)
    expect(await count('lead_intake')).toBe(0)
  })

  it('503: хранилище недоступно или полно — заявка сохранена, фото нет; после восстановления тот же ключ проходит', async () => {
    const { r, request_id } = await lead()
    expect(r.statusCode).toBe(204)
    s3.failPut = true
    expect((await photo(request_id, jpeg())).statusCode).toBe(503)
    expect(await count('deals')).toBe(1)
    expect(await count('lead_photos')).toBe(0)
    s3.failPut = false
    expect((await photo(request_id, jpeg())).statusCode).toBe(204)
    expect(await count('lead_photos')).toBe(1)
  })

  it('503: хранилище не настроено', async () => {
    await app.close()
    await boot({ s3: { ...fakeS3(), configured: false } })
    const { request_id } = await lead()
    expect((await photo(request_id, jpeg())).statusCode).toBe(503)
  })

  it('CORS: preflight разрешает нужные заголовки только сайтам проекта', async () => {
    await app.db.prepare("UPDATE projects SET origins = 'https://vizor.example.test' WHERE slug = 'nevarium-vizor'").run()
    await app.refreshProjectsOriginCache()
    const ok = await app.inject({ method: 'OPTIONS', url: '/api/leads/abc/photos', headers: { origin: 'https://vizor.example.test', 'access-control-request-method': 'POST' } })
    expect(ok.statusCode).toBe(204)
    for (const h of ['content-type', 'x-photo-index', 'x-file-name', 'idempotency-key']) expect(ok.headers['access-control-allow-headers']).toContain(h)
    expect(ok.headers['access-control-allow-origin']).toBe('https://vizor.example.test')
    const bad = await app.inject({ method: 'OPTIONS', url: '/api/leads/abc/photos', headers: { origin: 'https://evil.example.test' } })
    expect(bad.statusCode).toBe(403)
  })
})

describe('просмотр в CRM — только вошедшим', () => {
  it('список и скачивание: без входа 401; с входом — файл как вложение, nosniff, без кеша; открытие в журнале', async () => {
    const { request_id } = await lead()
    const buf = jpeg(512)
    await photo(request_id, buf, { name: 'Ванная.jpg' })
    const contact = await one('SELECT id FROM contacts')
    const rowId = (await one('SELECT id FROM lead_photos')).id

    expect((await app.inject({ method: 'GET', url: `/api/crm/contacts/${contact.id}/photos` })).statusCode).toBe(401)
    expect((await app.inject({ method: 'GET', url: `/api/crm/photos/${rowId}` })).statusCode).toBe(401)

    const list = (await crm('GET', `/api/crm/contacts/${contact.id}/photos`)).json()
    expect(list.items).toHaveLength(1)
    expect(list.items[0]).toMatchObject({ id: rowId, size: 512, original_name: 'Ванная.jpg', mime: 'image/jpeg' })
    expect(JSON.stringify(list)).not.toContain('storage_key')

    const dl = await crm('GET', `/api/crm/photos/${rowId}`)
    expect(dl.statusCode).toBe(200)
    expect(dl.rawPayload.equals(buf)).toBe(true)
    expect(dl.headers['content-disposition']).toMatch(/^attachment; filename="photo-\d+\.jpg"; filename\*=UTF-8''/)
    expect(dl.headers['content-disposition']).toContain(encodeURIComponent('Ванная.jpg'))
    expect(dl.headers['x-content-type-options']).toBe('nosniff')
    expect(dl.headers['cache-control']).toContain('no-store')
    expect(dl.headers['content-type']).toBe('image/jpeg')
    expect(Number((await one("SELECT COUNT(*) c FROM audit_log WHERE action = 'view' AND entity = 'lead_photos'")).c)).toBe(1)
    expect((await crm('GET', '/api/crm/photos/99999')).statusCode).toBe(404)
  })

  it('объект пропал из хранилища — 404, хранилище недоступно — 503', async () => {
    const { request_id } = await lead()
    await photo(request_id, jpeg())
    const row = await one('SELECT id, storage_key FROM lead_photos')
    s3.store.delete(row.storage_key)
    expect((await crm('GET', `/api/crm/photos/${row.id}`)).statusCode).toBe(404)
    s3.get = async () => { throw new Error('down') }
    expect((await crm('GET', `/api/crm/photos/${row.id}`)).statusCode).toBe(503)
  })

  it('«Настройки»: занятое место считается по таблице', async () => {
    const { request_id } = await lead()
    await photo(request_id, jpeg(1000), { idx: 0 })
    await photo(request_id, jpeg(500), { idx: 1 })
    const settings = (await crm('GET', '/api/crm/settings')).json()
    expect(settings.photos).toMatchObject({ count: 2, bytes: 1500, configured: true })
    expect(settings.photos.limitBytes).toBe(1024 * 1024 * 1024)
  })
})

describe('удаление: строка и объект не расходятся (персональные данные — EXIF с координатами)', () => {
  async function leadWithPhotos(n = 2) {
    const { request_id } = await lead()
    for (let i = 0; i < n; i++) await photo(request_id, jpeg(64, i + 1), { idx: i })
    return request_id
  }

  it('удаление сделки: строки уходят сразу, объекты — очередью, фоновый проход чистит бакет', async () => {
    await leadWithPhotos(2)
    const deal = await one('SELECT id FROM deals')
    expect(s3.store.size).toBe(2)
    expect((await crm('DELETE', `/api/crm/deals/${deal.id}`)).statusCode).toBe(200)
    expect(await count('lead_photos')).toBe(0)
    expect(await count('photo_deletions')).toBe(2)
    expect(s3.store.size).toBe(2)
    await app.photoSweep()
    expect([...s3.store.keys()].filter((k) => !k.startsWith('acts/'))).toEqual([])
    expect(await count('photo_deletions')).toBe(0)
  })

  it('сделка с записью о повторной заявке удаляется: история по контакту остаётся, ссылка на сделку рвётся (раньше — 500 по FK)', async () => {
    const phone = '+79990000000'
    const first = await lead({ contact: phone, plan: 'stage' })
    await photo(first.request_id, jpeg(64, 1), { idx: 0 })
    await lead({ contact: phone, plan: 'house' }) // тот же человек → «Повторная заявка» → interactions.deal_id
    const deal = await one('SELECT id, contact_id FROM deals')
    const before = await all('SELECT id, deal_id FROM interactions WHERE deal_id IS NOT NULL')
    expect(before.length).toBeGreaterThan(0)
    expect((await crm('DELETE', `/api/crm/deals/${deal.id}`)).statusCode).toBe(200)
    const after = await all('SELECT id, deal_id FROM interactions')
    expect(after.length).toBe(before.length)
    expect(after.every((r) => r.deal_id === null)).toBe(true)
    expect(await count('lead_photos')).toBe(0)
    expect((await crm('DELETE', `/api/crm/contacts/${deal.contact_id}`)).statusCode).toBe(200)
  })

  it('хранилище недоступно при удалении — строка уже не видна, объект ждёт в очереди и удаляется позже', async () => {
    await leadWithPhotos(1)
    const deal = await one('SELECT id FROM deals')
    await crm('DELETE', `/api/crm/deals/${deal.id}`)
    s3.failDel = true
    await app.photoSweep()
    // Удаление сделки — с актом (ADR-038), его копия тоже ложится в хранилище (acts/…): считаем только фото.
    expect([...s3.store.keys()].filter((k) => !k.startsWith('acts/'))).toHaveLength(1)
    expect(await one('SELECT attempts, last_error FROM photo_deletions')).toMatchObject({ attempts: 1, last_error: 'ECONNECTION' })
    s3.failDel = false
    await app.photoSweep()
    expect([...s3.store.keys()].filter((k) => !k.startsWith('acts/'))).toEqual([])
  })

  it('удаление по требованию стирает фото клиента (ADR-035)', async () => {
    await leadWithPhotos(2)
    const contact = await one('SELECT id FROM contacts')
    expect((await crm('POST', `/api/crm/contacts/${contact.id}/erase`)).statusCode).toBe(200)
    expect(await count('lead_photos')).toBe(0)
    expect(await count('lead_intake')).toBe(0)
    await app.photoSweep()
    expect([...s3.store.keys()].filter((k) => !k.startsWith('acts/'))).toEqual([])
  })

  it('удаление контакта стирает и фото, привязанные к нему напрямую (если сделку удалили раньше)', async () => {
    const request_id = await leadWithPhotos(1)
    const deal = await one('SELECT id, contact_id FROM deals')
    // фото, оставшееся за контактом без сделки (защитный путь: обычно оно уходит вместе со сделкой)
    s3.store.set('orphan-key.jpg', { body: jpeg(), mime: 'image/jpeg' })
    await app.db.prepare('INSERT INTO lead_photos (contact_id, deal_id, request_id, idx, storage_key, mime, size, sha256, original_name, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(deal.contact_id, 0, `${request_id}-x`, 0, 'orphan-key.jpg', 'image/jpeg', 64, 'x', '', now())
    expect((await crm('DELETE', `/api/crm/deals/${deal.id}`)).statusCode).toBe(200)
    expect(await count('lead_photos')).toBe(1)
    expect((await crm('DELETE', `/api/crm/contacts/${deal.contact_id}`)).statusCode).toBe(200)
    expect(await count('lead_photos')).toBe(0)
    await app.photoSweep()
    expect([...s3.store.keys()].filter((k) => !k.startsWith('acts/'))).toEqual([])
  })

  it('импорт дампа удаляет все фото: файлов в дампе нет, а id контактов после восстановления другие', async () => {
    await leadWithPhotos(2)
    const dump = (await crm('GET', '/api/crm/export')).json()
    expect(JSON.stringify(dump)).not.toContain('storage_key')
    expect(dump.lead_photos).toBeUndefined()
    expect((await crm('POST', '/api/crm/import', dump)).statusCode).toBe(200)
    expect(await count('lead_photos')).toBe(0)
    await app.photoSweep()
    expect([...s3.store.keys()].filter((k) => !k.startsWith('acts/'))).toEqual([])
  })
})

describe('уведомление «📷 N фото» и уборка окна приёма', () => {
  it('одно сообщение на заявку через две минуты после первого фото; число есть, ПДн нет; повторно не шлётся', async () => {
    const { request_id } = await lead({ name: 'Иван Секретов' })
    for (let i = 0; i < 3; i++) await photo(request_id, jpeg(64, i + 1), { idx: i })
    const before = Number((await one("SELECT COUNT(*) c FROM outbox WHERE kind = 'text'")).c)
    await app.photoSweep()
    expect(Number((await one("SELECT COUNT(*) c FROM outbox WHERE kind = 'text'")).c)).toBe(before) // рано: пара минут ещё не прошла
    await app.db.prepare('UPDATE lead_intake SET first_photo_at = ? WHERE request_id = ?').run(new Date(Date.now() - 3 * 60_000).toISOString(), request_id)
    await app.photoSweep()
    await app.photoSweep()
    const texts = (await all("SELECT payload FROM outbox WHERE kind = 'text'")).map((r) => JSON.parse(r.payload).text)
    expect(texts).toHaveLength(before + 1)
    const msg = texts.at(-1)
    expect(msg).toContain('фото: 3')
    expect(msg).not.toContain('Секретов')
    expect(msg).not.toContain('+7900')
  })

  it('записи окна приёма старше двух часов убираются', async () => {
    const { request_id } = await lead()
    await app.db.prepare('UPDATE lead_intake SET created_at = ? WHERE request_id = ?').run(new Date(Date.now() - 3 * 3600_000).toISOString(), request_id)
    await app.photoSweep()
    expect(await count('lead_intake')).toBe(0)
  })
})
