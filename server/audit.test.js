// @vitest-environment node
// Номер карточки в журнале действий стирается при удалении и обезличивании контакта (ADR-034, дополнение задания сайта
// Визора 2026-12-11: «без этого политику не выкладываем»). Записи остаются — что произошло и когда, — но без номера.
import pg from 'pg'
import { newDb } from 'pg-mem'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Writable } from 'node:stream'
import { buildApp } from './app.js'
import { hashPassword, resetThrottle } from './auth.js'
import { now, openDb, scrubOutboxCardNumbers } from './db.js'
import { scrubAuditDetail } from './audit.js'
import { leadMessage, sendMax, sendTelegram } from './telegram.js'

// TEST_DATABASE_URL — тот же набор на настоящем Postgres, своя схема на тест (как в api.test.js).
const REAL_PG = process.env.TEST_DATABASE_URL || ''
let schemaSeq = 0
async function makePool() {
  if (!REAL_PG) return new (newDb().adapters.createPg()).Pool()
  const schema = `au${process.pid}_${process.env.VITEST_WORKER_ID ?? 0}_${++schemaSeq}`
  const admin = new pg.Pool({ connectionString: REAL_PG, max: 1 })
  await admin.query(`CREATE SCHEMA "${schema}"`)
  await admin.end()
  const pool = new pg.Pool({ connectionString: REAL_PG, options: `-c search_path="${schema}" -c lock_timeout=5000ms`, max: 4 })
  pool.__schema = schema
  return pool
}
async function dropPool(pool) {
  if (!REAL_PG || !pool?.__schema) return
  try { await pool.end() } catch { /* уже закрыт вместе с приложением */ }
  const admin = new pg.Pool({ connectionString: REAL_PG, max: 1 })
  await admin.query(`DROP SCHEMA "${pool.__schema}" CASCADE`)
  await admin.end()
}

let app, cookie, pool, logLines

async function start({ logged = false } = {}) {
  resetThrottle()
  pool = await makePool()
  logLines = []
  const stream = new Writable({ write(chunk, _enc, cb) { logLines.push(String(chunk)); cb() } })
  app = await buildApp({ dbConfig: pool, secure: false, ...(logged ? { logger: { level: 'info', stream } } : {}) })
  await app.db.prepare('INSERT INTO users (name,email,password_hash,role,created_at) VALUES (?,?,?,?,?)')
    .run('Владелец', 'owner@example.ru', await hashPassword('password123'), 'admin', now())
  await app.ready()
  cookie = (await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'owner@example.ru', password: 'password123' } })).headers['set-cookie']
}
beforeEach(async () => { await start() })
afterEach(async () => {
  try { await app?.close?.() } finally { await dropPool(pool) }
})

const one = (sql, ...a) => app.db.prepare(sql).get(...a)
const all = (sql, ...a) => app.db.prepare(sql).all(...a)
const crm = (method, url, payload) => app.inject({ method, url, payload, headers: { cookie } })
const contact = async (fields = {}) => (await crm('POST', '/api/crm/contacts', { name: 'ТЕСТ Иван', ...fields })).json().item
/** Запись журнала «как до этой правки»: без contact_id, номер только в тексте или в entity_id. */
const legacyRow = (entity, entityId, detail) =>
  app.db.prepare('INSERT INTO audit_log (user_id, user_email, action, entity, entity_id, detail, created_at) VALUES (?,?,?,?,?,?,?)')
    .run(null, 'system', 'update', entity, entityId, detail, now())
/** Есть ли в журнале хоть какой-то след карточки id: в contact_id, в entity_id записи о карточке или «#id» в тексте. */
async function traces(id) {
  const rows = await all('SELECT entity, entity_id, contact_id, detail FROM audit_log')
  const mention = new RegExp(`#${id}(?!\\d)`)
  return rows.filter((r) => Number(r.contact_id) === id || (r.entity === 'contacts' && Number(r.entity_id) === id) || mention.test(r.detail || ''))
}

describe('текст записи без номеров (scrubAuditDetail)', () => {
  it('номер карточки, слитой карточки и тарифов, маска почты и номер отчёта NVizor стираются; остальное остаётся', () => {
    expect(scrubAuditDetail('вход в кабинет через Яндекс ID: контакт #12')).toBe('вход в кабинет через Яндекс ID: контакт #—')
    expect(scrubAuditDetail('слита карточка #7: deals 2, tasks 1')).toBe('слита карточка #—: deals 2, tasks 1')
    expect(scrubAuditDetail('переведён в пакет: stage #3, #4 → full, засчитано 900₽')).toBe('переведён в пакет: stage #—, #— → full, засчитано 900₽')
    expect(scrubAuditDetail('письмо клиенту «upload_open»: контакт #5, i***@mail.ru')).toBe('письмо клиенту «upload_open»: контакт #—, ***')
    expect(scrubAuditDetail('открыт отчёт НВ-2026-0012 (контакт #5)')).toBe('открыт отчёт — (контакт #—)')
    expect(scrubAuditDetail('отчёт НВ 12: новая версия 2 (контакт #5)')).toBe('отчёт —: новая версия 2 (контакт #—)')
    expect(scrubAuditDetail('отчёт A-1 опубликован в кабинете (контакт #5)')).toBe('отчёт — опубликован в кабинете (контакт #—)')
    expect(scrubAuditDetail(null)).toBe('')
  })
})

describe('журнал помнит, чья карточка', () => {
  it('записи о контакте и его задаче несут contact_id; задача без контакта — нет', async () => {
    const c = await contact()
    const task = (await crm('POST', '/api/crm/tasks', { title: 'ТЕСТ позвонить', contact_id: c.id })).json().item
    await crm('PATCH', `/api/crm/tasks/${task.id}`, { title: 'ТЕСТ перезвонить' })
    const general = (await crm('POST', '/api/crm/tasks', { title: 'ТЕСТ общая' })).json().item
    expect(await one("SELECT contact_id FROM audit_log WHERE entity = 'contacts' AND entity_id = ?", c.id)).toEqual({ contact_id: c.id })
    expect((await all("SELECT contact_id FROM audit_log WHERE entity = 'tasks' AND entity_id = ?", task.id)).map((r) => r.contact_id)).toEqual([c.id, c.id])
    expect(await one("SELECT contact_id FROM audit_log WHERE entity = 'tasks' AND entity_id = ?", general.id)).toEqual({ contact_id: null })
  })
})

describe('удаление контакта стирает номер карточки в журнале', () => {
  it('записи остаются (что и когда), но без contact_id, entity_id и «#N»; чужие записи не тронуты', async () => {
    const c = await contact()
    const other = await contact({ name: 'ТЕСТ Другой' })
    const task = (await crm('POST', '/api/crm/tasks', { title: 'ТЕСТ позвонить', contact_id: c.id })).json().item
    // Записи до правки: номер только в тексте или в самой карточке; и чужая — номер, который начинается с того же числа.
    await legacyRow('client_identities', 999, `Яндекс ID привязан из кабинета: контакт #${c.id}`)
    await legacyRow('contacts', c.id, '')
    await legacyRow('tasks', task.id, '')
    await legacyRow('client_links', 998, `ссылка в кабинет выпущена: — → контакт #${c.id}0, без срока`)
    await legacyRow('contacts', other.id, `контакт #${other.id}`)
    const before = Number((await one('SELECT COUNT(*) c FROM audit_log')).c)

    const res = await crm('DELETE', `/api/crm/contacts/${c.id}`)
    expect(res.statusCode, res.body).toBe(200)

    expect(await traces(c.id)).toEqual([])
    // Ни одна запись не удалена; добавилась только запись об удалении — без номера.
    expect(Number((await one('SELECT COUNT(*) c FROM audit_log')).c)).toBe(before + 1)
    // Удаление сотрудником — тоже с актом (ADR-036): номер акта в записи, номера карточки нет.
    expect(await one("SELECT entity_id, contact_id, detail FROM audit_log WHERE action = 'delete' AND entity = 'contacts'"))
      .toEqual({ entity_id: null, contact_id: null, detail: 'удаление карточки сотрудником; сделок в сводку: 0; акт № 1' })
    expect(await one("SELECT detail, entity_id FROM audit_log WHERE entity = 'client_identities'")).toEqual({ detail: 'Яндекс ID привязан из кабинета: контакт #—', entity_id: null })
    expect((await all("SELECT entity_id FROM audit_log WHERE entity = 'tasks'")).map((r) => r.entity_id)).toEqual([null, null])
    // Чужое не тронуто: «#<id>0» — другой номер, и записи другой карточки на месте.
    expect(await one("SELECT detail FROM audit_log WHERE entity = 'client_links'")).toEqual({ detail: `ссылка в кабинет выпущена: — → контакт #${c.id}0, без срока` })
    expect((await traces(other.id)).length).toBeGreaterThanOrEqual(2)
  })

  it('удаление сделки, задачи — запись с номером записи и с карточкой (её контакт ещё жив)', async () => {
    const c = await contact()
    const task = (await crm('POST', '/api/crm/tasks', { title: 'ТЕСТ', contact_id: c.id })).json().item
    expect((await crm('DELETE', `/api/crm/tasks/${task.id}`)).statusCode).toBe(200)
    expect(await one("SELECT entity_id, contact_id FROM audit_log WHERE action = 'delete' AND entity = 'tasks'")).toEqual({ entity_id: task.id, contact_id: c.id })
  })
})

describe('удаление по требованию стирает номер карточки в журнале (ADR-034, ADR-035)', () => {
  it('сделка уходит в сводку, записи о ней и о карточке — без номеров; запись об удалении — без номера', async () => {
    const c = await contact()
    const deal = (await crm('POST', '/api/crm/deals', { title: 'ТЕСТ ремонт', contact_id: c.id, stage: 'Новый', amount: 1000 })).json().item
    await crm('PATCH', `/api/crm/deals/${deal.id}`, { stage: 'Переговоры' })
    await legacyRow('deals', deal.id, 'стадия до правки')
    const res = await crm('POST', `/api/crm/contacts/${c.id}/erase`)
    expect(res.statusCode, res.body).toBe(200)

    expect(await traces(c.id)).toEqual([])
    expect((await all("SELECT entity_id, contact_id FROM audit_log WHERE entity = 'deals'")).every((r) => r.entity_id === null && r.contact_id === null)).toBe(true)
    expect(await one("SELECT entity_id, contact_id, detail FROM audit_log WHERE action = 'delete' AND entity = 'contacts'"))
      .toEqual({ entity_id: null, contact_id: null, detail: 'исполнение запроса субъекта ПДн: удаление; сделок в сводку: 1; акт № 1' })
    expect(await one('SELECT id FROM deals WHERE id = ?', deal.id)).toBeFalsy()
    expect(await one('SELECT stage, deals FROM deal_totals')).toEqual({ stage: 'Переговоры', deals: 1 })
  })

  it('запрос субъекта ПДн: запись о нём сохраняет номер запроса — это подтверждение исполнения', async () => {
    const c = await contact()
    const created = await crm('POST', '/api/crm/pd-requests', { contact_id: c.id, kind: 'delete' })
    expect(created.statusCode, created.body).toBe(200)
    const reqId = created.json().id
    const res = await crm('PATCH', `/api/crm/pd-requests/${reqId}`, { status: 'done', erase: true })
    expect(res.statusCode, res.body).toBe(200)
    expect(await traces(c.id)).toEqual([])
    const rows = await all("SELECT entity_id FROM audit_log WHERE entity = 'pd_requests'")
    expect(rows.length).toBeGreaterThanOrEqual(1)
    expect(rows.every((r) => r.entity_id === reqId)).toBe(true)
    expect(await one('SELECT contact_id, status FROM pd_requests WHERE id = ?', reqId)).toEqual({ contact_id: null, status: 'done' })
  })

  it('карточка, обезличенная до ADR-035, удаляется уборкой — номер стирается и в оставшихся записях', async () => {
    const c = await contact()
    await app.db.prepare("UPDATE contacts SET name = ?, phone = '', anonymized_at = ? WHERE id = ?").run(`Удалённый контакт #${c.id}`, now(), c.id)
    await legacyRow('client_links', 997, `ссылки в кабинет отозваны: контакт #${c.id}`)
    expect(await app.runRetentionSweep()).toMatchObject({ anonymized: 1, expired: 0, failed: 0 })
    expect(await traces(c.id)).toEqual([])
    expect(await one('SELECT id FROM contacts WHERE id = ?', c.id)).toBeFalsy()
  })
})

describe('слияние: записи журнала слитой карточки переходят к оставшейся', () => {
  it('удаление оставшейся стирает номера обеих карточек', async () => {
    const keep = await contact({ name: 'ТЕСТ Основной', phone: '+7 900 111-22-33' })
    const drop = await contact({ name: 'ТЕСТ Лишний', phone: '89001112233' })
    await legacyRow('client_identities', 996, `вход в кабинет через VK ID: контакт #${drop.id}`)
    const merged = await crm('POST', `/api/crm/contacts/${keep.id}/merge`, { from_id: drop.id })
    expect(merged.statusCode, merged.body).toBe(200)
    expect(await one("SELECT contact_id FROM audit_log WHERE entity = 'client_identities'")).toEqual({ contact_id: keep.id })
    expect(await one("SELECT contact_id FROM audit_log WHERE action = 'merge'")).toEqual({ contact_id: keep.id })

    expect((await crm('DELETE', `/api/crm/contacts/${keep.id}`)).statusCode).toBe(200)
    expect(await traces(keep.id)).toEqual([])
    expect(await traces(drop.id)).toEqual([])
  })
})

describe('дамп', () => {
  it('v14 несёт audit_log.contact_id, импорт своего экспорта его сохраняет', async () => {
    const c = await contact()
    const dump = (await crm('GET', '/api/crm/export')).json()
    expect(dump.version).toBe(16)
    expect(dump.audit_log.find((r) => r.entity === 'contacts').contact_id).toBe(c.id)
    expect((await crm('POST', '/api/crm/import', dump)).statusCode).toBe(200)
    expect(await one("SELECT contact_id FROM audit_log WHERE entity = 'contacts' AND action = 'create'")).toEqual({ contact_id: c.id })
  })
})

describe('лог процесса без номеров карточек', () => {
  it('«mutation» — только вид действия; «lead accepted» — без номера карточки', async () => {
    await app.close()
    await dropPool(pool)
    await start({ logged: true })
    const c = await contact()
    await app.inject({ method: 'POST', url: '/api/leads', payload: { name: 'ТЕСТ Пётр', contact: '+79215551400', task: 'ТЕСТ', project: 'nevarium-vizor' } })
    const entries = logLines.flatMap((l) => l.split('\n')).filter(Boolean).map((l) => JSON.parse(l))
    const mutations = entries.filter((e) => e.msg === 'mutation')
    expect(mutations.length).toBeGreaterThanOrEqual(1)
    for (const e of mutations) {
      expect(e).not.toHaveProperty('id')
      expect(e).not.toHaveProperty('detail')
    }
    const accepted = entries.find((e) => e.msg === 'lead accepted')
    expect(accepted).toBeTruthy()
    expect(accepted).not.toHaveProperty('contactId')
    expect(c.id).toBeGreaterThan(0)
  })
})

describe('уведомления в Telegram и MAX без номера карточки', () => {
  it('заявка: в очереди нет номера, ссылка ведёт на главную CRM', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/leads', payload: { name: 'ТЕСТ Пётр', contact: '+79215551401', task: 'ТЕСТ', project: 'nevarium-vizor' } })
    expect(res.statusCode).toBe(204)
    const row = await one("SELECT payload FROM outbox WHERE kind = 'lead'")
    const payload = JSON.parse(row.payload)
    expect(payload).not.toHaveProperty('contactId')
    const id = (await one('SELECT id FROM contacts ORDER BY id DESC LIMIT 1')).id
    const text = leadMessage(payload, { CRM_BASE_URL: 'https://crm.example.ru' })
    expect(text).toContain('Открыть: https://crm.example.ru/crm')
    expect(text).not.toContain('/crm/contacts')
    expect(text).not.toMatch(new RegExp(`(?<!\\d)${id}(?!\\d)`))
  })

  it('превью ссылок отключено: Telegram — в теле запроса, MAX — в адресе', async () => {
    const calls = []
    const fetchImpl = async (url, init) => { calls.push({ url: String(url), body: JSON.parse(init.body) }); return new Response('{}', { status: 200 }) }
    await sendTelegram('ТЕСТ', { TG_BOT_TOKEN: 't', TG_CHAT_ID: '1' }, fetchImpl)
    await sendMax('ТЕСТ', { MAX_BOT_TOKEN: 'm', MAX_CHAT_ID: '2' }, fetchImpl)
    expect(calls[0].body.link_preview_options).toEqual({ is_disabled: true })
    const max = new URL(calls[1].url)
    expect(max.searchParams.get('disable_link_preview')).toBe('true')
    expect(max.searchParams.get('chat_id')).toBe('2')
    expect(calls[1].body).toEqual({ text: 'ТЕСТ', format: 'html' })
  })

  it('старые строки очереди: номер стирается при старте, остальное не тронуто; повтор ничего не меняет', async () => {
    const put = (kind, payload) => app.db.prepare('INSERT INTO outbox (kind, payload, created_at) VALUES (?, ?, ?)').run(kind, payload, now())
    await put('lead', JSON.stringify({ projectName: 'Невариум Визор', source: 'форма', contactId: 15, suspicious: false }))
    await put('text', JSON.stringify({ text: '⏰ Истекает тариф клиента\nОткрыть: https://crm.example/crm/contacts/15' }))
    await put('text', JSON.stringify({ text: '⚠️ Запрос по персональным данным\nОткрыть: https://crm.example/crm/privacy' }))
    await put('text', 'не JSON')
    // Через openDb — тем же путём, что старт сервера. pg-mem не применяет схему повторно к готовой базе (его ограничение,
    // не Postgres), поэтому там очистка вызывается напрямую.
    if (REAL_PG) await openDb(app.db.pool)
    else expect(await scrubOutboxCardNumbers(app.db)).toBe(2)
    const rows = await all('SELECT kind, payload FROM outbox ORDER BY id')
    expect(JSON.parse(rows[0].payload)).toEqual({ projectName: 'Невариум Визор', source: 'форма', suspicious: false })
    expect(JSON.parse(rows[1].payload).text).toBe('⏰ Истекает тариф клиента\nОткрыть: https://crm.example/crm/tasks')
    expect(JSON.parse(rows[2].payload).text).toContain('/crm/privacy')
    expect(rows[3].payload).toBe('не JSON')
    expect(await scrubOutboxCardNumbers(app.db)).toBe(0)
  })
})
