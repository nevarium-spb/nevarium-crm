// @vitest-environment node
// Акты об уничтожении персональных данных и сроки хранения запросов (ADR-036, задание сайта 2026-12-14; приказ РКН № 179).
// Хранилище подставное, в памяти — как в photos.test.js. Данные — синтетика «ТЕСТ …».
import { newDb } from 'pg-mem'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from './app.js'
import { hashPassword, resetThrottle } from './auth.js'
import { now } from './db.js'
import { ACT_REASONS } from './acts.js'

function fakeS3() {
  const store = new Map()
  const s3 = {
    configured: true, store, versioning: '',
    async put(key, body, mime) { store.set(key, { body, mime }) },
    async get(key) { return store.get(key)?.body ?? null },
    async del(key) { store.delete(key) },
    async list(prefix) { return [...store.keys()].filter((k) => k.startsWith(prefix)) },
    async getVersioning() { return s3.versioning },
  }
  return s3
}

let app, cookie, s3

async function boot({ withS3 = true } = {}) {
  resetThrottle()
  s3 = withS3 ? fakeS3() : null
  const pool = new (newDb().adapters.createPg()).Pool()
  app = await buildApp({ dbConfig: pool, secure: false, ...(s3 ? { s3 } : {}) })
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
const count = async (sql, ...a) => Number((await one(sql, ...a)).c)
const crm = (method, url, payload) => app.inject({ method, url, payload, headers: { cookie } })
const newContact = async (name) => (await crm('POST', '/api/crm/contacts', { name, phone: '+7 900 000-00-01' })).json().item
const SIGNER = { operator: 'ТЕСТ Оператор', address: 'ТЕСТ адрес', processor: 'ТЕСТ Хостинг, ТЕСТ адрес', signerName: 'ТЕСТ Подписант', signerPosition: 'ТЕСТ должность' }
const signTasks = () => all("SELECT id, title, done FROM tasks WHERE title LIKE 'Подписать акт%' ORDER BY id")

describe('акт при удалении сотрудником', () => {
  it('один акт за сутки на все удаления; подпись — только с реквизитами; после подписи — новый акт', async () => {
    const a = await newContact('ТЕСТ Спам 1')
    const b = await newContact('ТЕСТ Спам 2')
    expect((await crm('DELETE', `/api/crm/contacts/${a.id}`)).statusCode).toBe(200)
    expect((await crm('DELETE', `/api/crm/contacts/${b.id}`)).statusCode).toBe(200)

    const acts = await all('SELECT * FROM destruction_acts')
    expect(acts).toHaveLength(1)
    expect(acts[0]).toMatchObject({ reason: 'staff', subject: '', pd_request_id: null, signed_at: null })
    expect(JSON.parse(acts[0].cards).map((c) => c.id)).toEqual([a.id, b.id])
    expect(JSON.parse(acts[0].log)).toHaveLength(2)
    expect(JSON.parse(acts[0].categories)).toEqual(['фамилия, имя (как указаны в обращении)', 'номер телефона'])
    // В акте нет имён — только номера карточек.
    expect(JSON.stringify(acts[0])).not.toMatch(/ТЕСТ Спам/)
    expect(await signTasks()).toHaveLength(1)

    const list = (await crm('GET', '/api/crm/acts')).json()
    expect(list.items).toHaveLength(1)
    expect(list.signerReady).toBe(false)
    expect(list.items[0].keepUntil.slice(0, 4)).toBe(String(Number(list.items[0].actDate.slice(0, 4)) + 3))

    const early = await crm('POST', `/api/crm/acts/${acts[0].id}/sign`, { method: 'paper' })
    expect(early.statusCode).toBe(400)
    expect(early.json().error).toBe('signer_required')

    // Без лица по поручению — тоже нельзя (задание сайта 2026-12-15, ADR-037).
    const { processor, ...noProcessor } = SIGNER
    expect((await crm('PATCH', '/api/crm/settings', { act: noProcessor })).statusCode).toBe(200)
    expect((await crm('POST', `/api/crm/acts/${acts[0].id}/sign`, { method: 'paper' })).json().error).toBe('signer_required')
    expect((await crm('PATCH', '/api/crm/settings', { act: { processor } })).statusCode).toBe(200)
    // Удалял сотрудник без ФИО и должности в профиле — акт не подписать, пока их нет.
    const noName = (await crm('GET', `/api/crm/acts/${acts[0].id}`)).json().item
    expect(noName).toMatchObject({ ready: false, missing: 'performer_required' })
    expect(noName.performers).toEqual([expect.objectContaining({ kind: 'user', fullName: '', missing: true })])
    expect((await crm('POST', `/api/crm/acts/${acts[0].id}/sign`, { method: 'paper' })).json().error).toBe('performer_required')
    expect((await crm('PATCH', '/api/crm/me', { fullName: 'ТЕСТ Владелец Иванович', position: 'ТЕСТ директор' })).statusCode).toBe(200)
    const named = (await crm('GET', `/api/crm/acts/${acts[0].id}`)).json().item
    expect(named.ready).toBe(true)
    expect(named.performers).toEqual([expect.objectContaining({ kind: 'user', fullName: 'ТЕСТ Владелец Иванович', position: 'ТЕСТ директор' })])
    // Подписывают все названные: подписант и тот, кто удалял.
    expect(named.signatures.map((s) => [s.fullName, s.role])).toEqual([['ТЕСТ Владелец Иванович', 'Уничтожение выполнил'], ['ТЕСТ Подписант', 'От оператора']])
    expect(named.items.map((i) => i.label)).toEqual([expect.stringMatching(new RegExp(`^карточка № ${a.id} от `)), expect.stringMatching(new RegExp(`^карточка № ${b.id} от `))])
    expect(named.method).toMatch(/Резервные копии хостинга хранятся до 30 дней: копии с этими данными истекут не позже \d\d\.\d\d\.\d{4}/)
    expect((await crm('POST', `/api/crm/acts/${acts[0].id}/sign`, { method: 'fax' })).json().error).toBe('bad_method')
    const ok = await crm('POST', `/api/crm/acts/${acts[0].id}/sign`, { method: 'paper' })
    expect(ok.statusCode, ok.body).toBe(200)
    expect((await signTasks()).map((t) => Number(t.done))).toEqual([1])
    expect((await crm('POST', `/api/crm/acts/${acts[0].id}/sign`, { method: 'ep' })).statusCode).toBe(409)
    expect(await count("SELECT COUNT(*) c FROM audit_log WHERE action = 'sign' AND entity = 'destruction_acts'")).toBe(1)

    // Реквизиты в подписанном акте — снимок на момент подписи: смена настроек его не меняет.
    await crm('PATCH', '/api/crm/settings', { act: { ...SIGNER, signerName: 'ТЕСТ Другой' } })
    const view = (await crm('GET', `/api/crm/acts/${acts[0].id}`)).json().item
    expect(view.signer).toMatchObject({ operator: 'ТЕСТ Оператор', name: 'ТЕСТ Подписант', position: 'ТЕСТ должность' })
    expect(view.signedMethodText).toMatch(/на бумаге/)

    // Акт подписан — следующее удаление того же дня идёт в новый акт.
    const c = await newContact('ТЕСТ Спам 3')
    await crm('DELETE', `/api/crm/contacts/${c.id}`)
    expect(await count('SELECT COUNT(*) c FROM destruction_acts')).toBe(2)
  })

  it('акты видит и подписывает только администратор', async () => {
    await app.db.prepare('INSERT INTO users (name,email,password_hash,role,created_at) VALUES (?,?,?,?,?)')
      .run('Сотрудник', 'm@example.ru', await hashPassword('password123'), 'member', now())
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'm@example.ru', password: 'password123' } })
    const member = login.headers['set-cookie']
    for (const [method, url] of [['GET', '/api/crm/acts'], ['GET', '/api/crm/acts/1'], ['POST', '/api/crm/acts/1/sign'], ['GET', '/api/crm/storage/versioning']]) {
      expect((await app.inject({ method, url, payload: method === 'POST' ? { method: 'ep' } : undefined, headers: { cookie: member } })).statusCode, url).toBe(403)
    }
  })
})

// Удаление сделки сотрудником — тоже уничтожение ПДн (ADR-038, решение владельца 2026-12-16): текст заявки, тариф, контакт для
// счёта, сумма, источник и фото уходят со сделкой. Карточка, её взаимодействия и согласия остаются.
describe('основания в акте — тексты юриста сайта (ADR-038)', () => {
  it('перепривязка, конец доступа, удаление сделки', () => {
    expect(ACT_REASONS.binding_relink).toMatch(/^прекращение действия согласия на прежнюю привязку \(согласие действовало, пока аккаунт привязан\): клиент привязал в личном кабинете другой аккаунт того же сервиса/)
    expect(ACT_REASONS.binding_expired).toMatch(/^достижение цели обработки \(утрата необходимости в ней\): /)
    expect(ACT_REASONS.deal_staff).toMatch(/сделка удалена сотрудником/)
  })
})

describe('акт при удалении сделки', () => {
  const newDeal = async (contactId, over = {}) => (await crm('POST', '/api/crm/deals', { contact_id: contactId, title: 'ТЕСТ сделка', ...over })).json().item

  it('сделка: суточный акт «не нужны для целей», номер сделки и карточки; карточка и согласие остаются; журнал — с актом', async () => {
    const c = await newContact('ТЕСТ Клиент')
    const d = await newDeal(c.id, { amount: 5000, note: 'ТЕСТ текст заявки' })
    await app.db.prepare("INSERT INTO consents (contact_id, deal_id, project_id, version, text, accepted_at, created_at) VALUES (?, ?, 1, 'v', 'ТЕСТ', ?, ?)").run(c.id, d.id, now(), now())
    const d2 = await newDeal(c.id)
    expect((await crm('DELETE', `/api/crm/deals/${d.id}`)).statusCode).toBe(200)
    expect((await crm('DELETE', `/api/crm/deals/${d2.id}`)).statusCode).toBe(200)

    const acts = await all('SELECT * FROM destruction_acts')
    expect(acts).toHaveLength(1)
    expect(acts[0]).toMatchObject({ reason: 'deal_staff', pd_request_id: null })
    expect(JSON.parse(acts[0].cards)).toEqual([
      expect.objectContaining({ kind: 'deal', id: d.id, contact_id: c.id }),
      expect.objectContaining({ kind: 'deal', id: d2.id, contact_id: c.id }),
    ])
    expect(JSON.parse(acts[0].systems)).toHaveLength(1)
    expect(JSON.stringify(acts[0])).not.toMatch(/ТЕСТ Клиент|ТЕСТ текст|5000/)
    expect(await count('SELECT COUNT(*) c FROM contacts')).toBe(1)
    expect(await one('SELECT contact_id, deal_id FROM consents')).toEqual({ contact_id: c.id, deal_id: null })
    expect((await all("SELECT detail, contact_id FROM audit_log WHERE entity = 'deals' AND action = 'delete' ORDER BY id")).map((r) => r.detail))
      .toEqual([`удаление сделки сотрудником; акт № ${acts[0].id}`, `удаление сделки сотрудником; акт № ${acts[0].id}`])
    const view = (await crm('GET', `/api/crm/acts/${acts[0].id}`)).json().item
    expect(view.items[0].label).toMatch(new RegExp(`^сделка № ${d.id} от \\d\\d\\.\\d\\d\\.\\d{4} \\(карточка № ${c.id}\\)$`))
    expect(view.reasonText).toMatch(/сделка удалена сотрудником/)
  })

  it('демо-сделка — без акта; у удалённой карточки акт свой (staff), сделки в него не попадают', async () => {
    const c = await newContact('ТЕСТ Демо')
    const d = await newDeal(c.id)
    await app.db.prepare('UPDATE deals SET demo = 1 WHERE id = ?').run(d.id)
    expect((await crm('DELETE', `/api/crm/deals/${d.id}`)).statusCode).toBe(200)
    expect(await count('SELECT COUNT(*) c FROM destruction_acts')).toBe(0)
    expect((await one("SELECT detail FROM audit_log WHERE entity = 'deals' AND action = 'delete'")).detail).toBe('')
  })

  it('восстановление базы вернуло удалённую сделку — удаляется снова по акту; новая сделка с тем же номером — нет', async () => {
    const c = await newContact('ТЕСТ Клиент')
    const d = await newDeal(c.id)
    const row = await one('SELECT * FROM deals WHERE id = ?', d.id)
    await crm('DELETE', `/api/crm/deals/${d.id}`)
    const back = (created_at) => app.db.prepare('INSERT INTO deals (id, contact_id, title, stage, project_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(row.id, row.contact_id, row.title, row.stage, row.project_id, created_at, row.updated_at)
    await back(row.created_at)
    expect((await app.replayErasures()).deals).toBe(1)
    expect(await count('SELECT COUNT(*) c FROM deals')).toBe(0)
    expect(await count("SELECT COUNT(*) c FROM destruction_acts WHERE reason = 'restore'")).toBe(1)
    // Та же строка, но другое время создания — это другая сделка, не трогаем.
    await back('2030-01-01T00:00:00.000Z')
    expect((await app.replayErasures()).deals).toBe(0)
    expect(await count('SELECT COUNT(*) c FROM deals')).toBe(1)
  })
})

describe('копия акта в хранилище и восстановление базы', () => {
  it('копия уходит в S3; база из старого бэкапа — акт возвращается из копии, вернувшаяся карточка удаляется снова', async () => {
    const c = await newContact('ТЕСТ Клиент')
    const row = await one('SELECT * FROM contacts WHERE id = ?', c.id)
    expect((await crm('DELETE', `/api/crm/contacts/${c.id}`)).statusCode).toBe(200)
    const act = await one('SELECT * FROM destruction_acts')

    await app.photoSweep()
    const key = `acts/${act.uid}.json`
    expect([...s3.store.keys()]).toEqual([key])
    const copy = JSON.parse(s3.store.get(key).body.toString('utf8'))
    expect(copy).toMatchObject({ id: act.id, uid: act.uid, reason: 'staff' })
    expect(copy).not.toHaveProperty('sign_task_id')
    expect(copy).not.toHaveProperty('backed_up_at')
    expect((await one('SELECT backed_up_at FROM destruction_acts')).backed_up_at).toBeTruthy()

    // «Бэкап Timeweb»: база на момент до удаления — карточка на месте, акта и задачи нет.
    await app.db.query('DELETE FROM destruction_acts; DELETE FROM tasks')
    await app.db.prepare('INSERT INTO contacts (id, name, phone, project_id, source, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(row.id, row.name, row.phone, row.project_id, row.source, row.created_at, row.updated_at)

    const out = await app.actsStartup()
    expect(out.restored).toBe(1)
    expect(out.replayed).toEqual({ contacts: 1, requests: 0, bindings: 0, free: 0, deals: 0, failed: 0 })
    expect(await count('SELECT COUNT(*) c FROM contacts')).toBe(0)
    const acts = await all('SELECT id, uid, reason FROM destruction_acts ORDER BY id')
    expect(acts.map((a) => [a.id, a.reason])).toEqual([[act.id, 'staff'], [act.id + 1, 'restore']])
    expect(acts[0].uid).toBe(act.uid)
    expect(await signTasks()).toHaveLength(2)

    // Повторный старт ничего не плодит.
    const again = await app.actsStartup()
    expect(again).toEqual({ restored: 0, backfilled: 0, replayed: { contacts: 0, requests: 0, bindings: 0, free: 0, deals: 0, failed: 0 } })
    expect(await signTasks()).toHaveLength(2)
  })

  it('карточка с тем же номером, но другим временем создания — другой человек: не трогаем', async () => {
    const c = await newContact('ТЕСТ Первый')
    await crm('DELETE', `/api/crm/contacts/${c.id}`)
    await app.db.prepare("INSERT INTO contacts (id, name, project_id, source, created_at, updated_at) VALUES (?, 'ТЕСТ Другой', 1, 'manual', '2030-01-01T00:00:00.000Z', '2030-01-01T00:00:00.000Z')").run(c.id)
    expect((await app.replayErasures()).contacts).toBe(0)
    expect(await count('SELECT COUNT(*) c FROM contacts')).toBe(1)
  })

  it('запрос из акта, вернувшийся неисполненным, — снова исполнен; заметка стёрта', async () => {
    const c = await newContact('ТЕСТ Заявитель')
    const created = (await crm('POST', '/api/crm/pd-requests', { contact_id: c.id, kind: 'delete', requester: 'test@x.ru', note: 'ТЕСТ текст' })).json()
    const before = await one('SELECT * FROM pd_requests WHERE id = ?', created.id)
    expect((await crm('PATCH', `/api/crm/pd-requests/${created.id}`, { status: 'done', erase: true })).statusCode).toBe(200)
    // Восстановление вернуло запрос в прежнем виде.
    await app.db.prepare("UPDATE pd_requests SET status = 'new', erased_at = NULL, outcome = '', note = ?, contact_id = NULL, resolved_at = NULL WHERE id = ?").run(before.note, created.id)
    expect((await app.replayErasures()).requests).toBe(1)
    expect(await one('SELECT status, outcome, note FROM pd_requests WHERE id = ?', created.id)).toEqual({ status: 'done', outcome: 'erased', note: '' })
  })
})

describe('акты задним числом за удаления до ADR-036', () => {
  it('запрос с удалением, удаление из карточки без запроса, уборка — по акту; удаление сотрудником без текста — нет', async () => {
    const ins = (detail, at, email = 'owner@example.ru') => app.db.prepare(
      "INSERT INTO audit_log (user_id, user_email, action, entity, entity_id, detail, created_at) VALUES (NULL, ?, 'delete', 'contacts', NULL, ?, ?)",
    ).run(email, detail, at)
    await app.db.prepare(`INSERT INTO pd_requests (kind, status, requester, source, due_date, resolved_at, erased_at, created_at, updated_at)
      VALUES ('delete', 'done', ?, 'site', '2026-12-20', '2026-12-13T09:00:00.000Z', '2026-12-13T09:00:00.000Z', '2026-12-10T09:00:00.000Z', '2026-12-13T09:00:00.000Z')`).run('test@x.ru')
    await ins('исполнение запроса субъекта ПДн: удаление; сделок в сводку: 1', '2026-12-13T09:00:01.000Z')
    await ins('исполнение запроса субъекта ПДн: удаление; сделок в сводку: 0', '2026-12-13T11:00:00.000Z')
    await ins('удаление карточки, обезличенной раньше (до перехода на удаление); сделок в сводку: 2', '2026-12-13T00:04:00.000Z', '')
    await ins('удаление по сроку хранения (3 года без обращений); сделок в сводку: 0', '2026-12-13T00:05:00.000Z', '')
    await ins('удаление по сроку хранения (3 года без обращений); сделок в сводку: 1', '2026-12-13T00:06:00.000Z', '')
    await ins('', '2026-12-12T10:00:00.000Z')
    await ins('удаление по сроку хранения (3 года без обращений); сделок в сводку: 0', '2020-05-01T00:05:00.000Z', '')

    const out = await app.actsStartup()
    expect(out.backfilled).toBe(4)
    const acts = await all('SELECT * FROM destruction_acts ORDER BY id')
    const by = (k) => acts.find((a) => a.source_key === k)
    expect(by('pd:1')).toMatchObject({ reason: 'request_delete', pd_request_id: 1, subject: 'test@x.ru', act_date: '2026-12-13' })
    expect(JSON.parse(by('pd:1').log)).toHaveLength(1)
    const card = acts.find((a) => String(a.source_key).startsWith('audit:') && a.reason === 'request_delete')
    expect(card.subject).toMatch(/^не сохранился/)
    expect(JSON.parse(by('audit:retention:2026-12-13').log)).toHaveLength(2)
    expect(by('audit:retention:2026-12-13').destroyed_by).toMatch(/ночная уборка/)
    expect(JSON.parse(by('audit:legacy:2026-12-13').log)).toHaveLength(1)
    expect(acts.every((a) => a.note.includes('задним числом'))).toBe(true)
    expect(await signTasks()).toHaveLength(4)

    expect((await app.actsStartup()).backfilled).toBe(0)
    expect(await count('SELECT COUNT(*) c FROM destruction_acts')).toBe(4)
  })
})

describe('срок хранения актов и запросов — 3 года', () => {
  it('уборка удаляет старые акты (копию — из хранилища) и запросы; за подписанным — задача уничтожить экземпляр', async () => {
    const act = (uid, date, signed) => app.db.prepare(`INSERT INTO destruction_acts (uid, act_date, reason, signed_at, created_at, updated_at)
      VALUES (?, ?, 'staff', ?, ?, ?)`).run(uid, date, signed, `${date}T10:00:00.000Z`, `${date}T10:00:00.000Z`)
    await act('a'.repeat(32), '2022-01-10', '2022-01-11T10:00:00.000Z')
    await act('b'.repeat(32), '2022-02-10', null)
    await act('c'.repeat(32), '2026-11-10', null)
    await app.db.prepare("INSERT INTO tasks (title, created_at, updated_at) VALUES ('Подписать акт об уничтожении ПДн № 2 от 10.02.2022 (Права ПДн → Акты)', ?, ?)").run(now(), now())
    const req = (status, resolved, erased) => app.db.prepare(`INSERT INTO pd_requests (kind, status, requester, source, due_date, resolved_at, erased_at, note, created_at, updated_at)
      VALUES ('delete', ?, ?, 'site', '2022-01-20', ?, ?, '', '2022-01-05T10:00:00.000Z', '2022-01-05T10:00:00.000Z')`).run(status, 'test@x.ru', resolved, erased)
    await req('done', '2022-01-10T10:00:00.000Z', '2022-01-10T10:00:00.000Z')
    await req('rejected', '2022-01-12T10:00:00.000Z', null)
    await req('new', null, null)
    await req('done', '2026-11-01T10:00:00.000Z', null)

    const res = await app.runRetentionSweep({ today: '2026-12-13' })
    expect(res).toMatchObject({ acts: 2, requests: 2, failed: 0 })
    expect((await all('SELECT act_date FROM destruction_acts')).map((r) => r.act_date)).toEqual(['2026-11-10'])
    expect((await all('SELECT storage_key FROM photo_deletions ORDER BY storage_key')).map((r) => r.storage_key))
      .toEqual([`acts/${'a'.repeat(32)}.json`, `acts/${'b'.repeat(32)}.json`])
    const titles = (await all('SELECT title FROM tasks')).map((t) => t.title)
    expect(titles).toEqual([expect.stringMatching(/^Уничтожить подписанный экземпляр акта об уничтожении ПДн № 1 от 10\.01\.2022/)])
    // Открытый запрос не трогаем, даже старый: он не исполнен.
    expect((await all('SELECT status FROM pd_requests ORDER BY id')).map((r) => r.status)).toEqual(['new', 'done'])
  })
})

describe('автоматическое удаление: кто назван в акте (ADR-037)', () => {
  it('за программу отвечает лицо из настроек; не задано — подписант; подписи без повторов', async () => {
    const c = await newContact('ТЕСТ Старый')
    await app.db.prepare("UPDATE contacts SET created_at = '2020-01-01T10:00:00.000Z' WHERE id = ?").run(c.id)
    await app.db.prepare("UPDATE interactions SET happened_at = '2020-01-01T10:00:00.000Z', created_at = '2020-01-01T10:00:00.000Z' WHERE contact_id = ?").run(c.id)
    expect((await app.runRetentionSweep({ today: '2026-12-15' })).expired).toBe(1)
    const [row] = await all('SELECT * FROM destruction_acts')
    expect(JSON.parse(row.performers)).toEqual([{ system: true }])
    const view = async () => (await crm('GET', `/api/crm/acts/${row.id}`)).json().item
    expect((await view()).missing).toBe('signer_required')

    await crm('PATCH', '/api/crm/settings', { act: SIGNER })
    let v = await view()
    expect(v.ready).toBe(true)
    expect(v.performers).toEqual([expect.objectContaining({ kind: 'system', fullName: 'ТЕСТ Подписант', position: 'ТЕСТ должность' })])
    expect(v.signatures).toHaveLength(1)

    await crm('PATCH', '/api/crm/settings', { act: { autoName: 'ТЕСТ Ответственный', autoPosition: '' } })
    expect((await view()).missing).toBe('performer_required')
    await crm('PATCH', '/api/crm/settings', { act: { autoPosition: 'ТЕСТ администратор' } })
    v = await view()
    expect(v.performers).toEqual([expect.objectContaining({ kind: 'system', fullName: 'ТЕСТ Ответственный', position: 'ТЕСТ администратор' })])
    expect(v.signatures.map((s) => s.fullName)).toEqual(['ТЕСТ Ответственный', 'ТЕСТ Подписант'])
    // Подписанный акт хранит снимок: смена настроек его не меняет.
    expect((await crm('POST', `/api/crm/acts/${row.id}/sign`, { method: 'paper' })).statusCode).toBe(200)
    await crm('PATCH', '/api/crm/settings', { act: { autoName: 'ТЕСТ Другой' } })
    expect((await view()).performers[0].fullName).toBe('ТЕСТ Ответственный')
  })
})

describe('версии файлов в хранилище (вопрос сайта 1)', () => {
  it('состояние читается из бакета; без хранилища — «не подключено»', async () => {
    expect((await crm('GET', '/api/crm/storage/versioning')).json()).toEqual({ configured: true, status: '' })
    s3.versioning = 'Suspended'
    expect((await crm('GET', '/api/crm/storage/versioning')).json()).toEqual({ configured: true, status: 'Suspended' })
    await app.close()
    await boot({ withS3: false })
    expect((await crm('GET', '/api/crm/storage/versioning')).json()).toEqual({ configured: false, status: null })
  })
})
