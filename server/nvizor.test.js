// @vitest-environment node
import { newDb } from 'pg-mem'
import { afterEach, describe, expect, it } from 'vitest'
import { buildApp } from './app.js'
import { hashPassword, resetThrottle } from './auth.js'
import { now, scrubNvizorFreeAudit } from './db.js'

const TOKEN = 'test-nvizor-token-0123456789abcdef0123456789'
const auth = { authorization: `Bearer ${TOKEN}` }

let app

async function makeApp(nvizorToken = TOKEN) {
  resetThrottle()
  const mem = newDb()
  const pool = new (mem.adapters.createPg()).Pool()
  app = await buildApp({ dbConfig: pool, secure: false, nvizorToken })
  await app.ready()
  return app
}

afterEach(async () => {
  await app?.close?.()
})

const record = (over = {}) => ({
  recordId: 'rec-1',
  objectRef: 'obj-1',
  clientName: 'Петров Пётр',
  clientPhone: '+7 (921) 000-00-01',
  devices: ['apple|iphone 15'],
  locations: [{ lat: 59.9386, lng: 30.3141 }],
  photoHashes: ['hash-a', 'hash-b'],
  usedAt: '2026-09-28T10:00:00.000Z',
  ...over
})

const search = (body) => app.inject({ method: 'POST', url: '/api/nvizor/free-reports/search', headers: auth, payload: body })

describe('NVizor: доступ по ключу приложения', () => {
  it('ключ не настроен — 503, а не работа без защиты', async () => {
    await makeApp(null)
    const res = await app.inject({ method: 'GET', url: '/api/nvizor/ping', headers: auth })
    expect(res.statusCode).toBe(503)
  })

  it('без ключа или с чужим ключом — 401; с верным — ok', async () => {
    await makeApp()
    expect((await app.inject({ method: 'GET', url: '/api/nvizor/ping' })).statusCode).toBe(401)
    expect(
      (await app.inject({ method: 'GET', url: '/api/nvizor/ping', headers: { authorization: 'Bearer wrong' } })).statusCode
    ).toBe(401)
    const ok = await app.inject({ method: 'GET', url: '/api/nvizor/ping', headers: auth })
    expect(ok.statusCode).toBe(200)
    expect(ok.json()).toEqual({ ok: true })
  })

  it('процентное кодирование пути не обходит проверку ключа (урок пентеста 2026-09-10)', async () => {
    await makeApp()
    for (const url of ['/api/%6Evizor/ping', '/api/nvizo%72/free-reports/search', '/api/%6E%76izor/ping']) {
      const res = await app.inject({ method: url.endsWith('search') ? 'POST' : 'GET', url, payload: url.endsWith('search') ? {} : undefined })
      expect([401, 404]).toContain(res.statusCode)
      expect(res.statusCode).not.toBe(200)
    }
  })
})

describe('NVizor: история бесплатных отчётов', () => {
  it('запись сохраняется, повтор той же записи не создаёт дубль', async () => {
    await makeApp()
    for (let i = 0; i < 2; i++) {
      const res = await app.inject({ method: 'POST', url: '/api/nvizor/free-reports', headers: auth, payload: record() })
      expect(res.statusCode).toBe(201)
    }
    const rows = await app.db.prepare('SELECT * FROM nvizor_free_reports').all()
    expect(rows).toHaveLength(1)
    expect(rows[0].phone_key).toBe('9210000001')
  })

  it('поиск отдаёт только записи с совпавшим признаком', async () => {
    await makeApp()
    await app.inject({ method: 'POST', url: '/api/nvizor/free-reports', headers: auth, payload: record() })
    await app.inject({
      method: 'POST',
      url: '/api/nvizor/free-reports',
      headers: auth,
      payload: record({ recordId: 'rec-2', clientName: 'Другой', clientPhone: '', devices: [], locations: [], photoHashes: ['z'] })
    })

    const byPhone = (await search({ clientPhone: '8 921 000 00 01' })).json().records
    expect(byPhone.map((r) => r.recordId)).toEqual(['rec-1'])

    // 44 м — то же место; 200 м — нет.
    expect((await search({ locations: [{ lat: 59.939, lng: 30.3141 }] })).json().records).toHaveLength(1)
    expect((await search({ locations: [{ lat: 59.9404, lng: 30.3141 }] })).json().records).toHaveLength(0)

    expect((await search({ devices: ['Apple|iPhone 15'] })).json().records.map((r) => r.recordId)).toEqual(['rec-1'])
    expect((await search({ photoHashes: ['z'] })).json().records.map((r) => r.recordId)).toEqual(['rec-2'])
    expect((await search({ clientName: ' петров  петр ' })).json().records.map((r) => r.recordId)).toEqual(['rec-1'])
    expect((await search({ clientPhone: '+79990000000' })).json().records).toEqual([])
  })

  it('без recordId или даты — 400', async () => {
    await makeApp()
    const res = await app.inject({ method: 'POST', url: '/api/nvizor/free-reports', headers: auth, payload: record({ recordId: '' }) })
    expect(res.statusCode).toBe(400)
  })
})

describe('NVizor: персональные данные и резервная копия', () => {
  async function login() {
    await app.db
      .prepare('INSERT INTO users (name,email,password_hash,role,created_at) VALUES (?,?,?,?,?)')
      .run('Админ', 'a@a.ru', await hashPassword('password123'), 'admin', now())
    const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'a@a.ru', password: 'password123' } })
    return res.headers['set-cookie']
  }

  it('обезличивание контакта стирает записи Free с тем же телефоном, чужие остаются', async () => {
    await makeApp()
    const cookie = await login()
    await app.inject({ method: 'POST', url: '/api/nvizor/free-reports', headers: auth, payload: record() })
    await app.inject({
      method: 'POST',
      url: '/api/nvizor/free-reports',
      headers: auth,
      payload: record({ recordId: 'rec-2', clientPhone: '+79990000000' })
    })
    const created = await app.inject({
      method: 'POST',
      url: '/api/crm/contacts',
      headers: { cookie },
      payload: { name: 'Петров', phone: '89210000001' }
    })
    expect(created.statusCode).toBeLessThan(300)
    const id = created.json().item.id
    const anon = await app.inject({ method: 'POST', url: `/api/crm/contacts/${id}/erase`, headers: { cookie } })
    expect(anon.statusCode).toBeLessThan(300)
    const left = await app.db.prepare('SELECT record_id FROM nvizor_free_reports').all()
    expect(left.map((r) => r.record_id)).toEqual(['rec-2'])
  })

  it('экспорт → импорт сохраняет записи Free; старый дамп без них их не стирает', async () => {
    await makeApp()
    const cookie = await login()
    await app.inject({ method: 'POST', url: '/api/nvizor/free-reports', headers: auth, payload: record() })
    const dump = (await app.inject({ method: 'GET', url: '/api/crm/export', headers: { cookie } })).json()
    expect(dump.nvizor_free_reports).toHaveLength(1)

    await app.db.prepare('DELETE FROM nvizor_free_reports').run()
    const restored = await app.inject({ method: 'POST', url: '/api/crm/import', headers: { cookie }, payload: dump })
    expect(restored.statusCode).toBeLessThan(300)
    expect((await app.db.prepare('SELECT record_id FROM nvizor_free_reports').all()).map((r) => r.record_id)).toEqual(['rec-1'])

    // Дамп до появления таблицы (v4): записи Free не трогаются.
    const old = { ...dump, version: 4 }
    delete old.nvizor_free_reports
    const again = await app.inject({ method: 'POST', url: '/api/crm/import', headers: { cookie }, payload: old })
    expect(again.statusCode).toBeLessThan(300)
    expect(await app.db.prepare('SELECT record_id FROM nvizor_free_reports').all()).toHaveLength(1)
  })
})

describe('NVizor: экран «NVizor Free» в CRM', () => {
  async function loginAs(role, email) {
    await app.db
      .prepare('INSERT INTO users (name,email,password_hash,role,created_at) VALUES (?,?,?,?,?)')
      .run(role, email, await hashPassword('password123'), role, now())
    const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password: 'password123' } })
    return res.headers['set-cookie']
  }
  const push = (over) => app.inject({ method: 'POST', url: '/api/nvizor/free-reports', headers: auth, payload: record(over) })
  const list = (cookie, q = '') =>
    app.inject({ method: 'GET', url: `/api/crm/nvizor-free${q ? `?q=${encodeURIComponent(q)}` : ''}`, headers: cookie ? { cookie } : {} })

  it('без входа — 401, ключ приложения вместо входа не годится, не-админ — 403', async () => {
    await makeApp()
    expect((await list()).statusCode).toBe(401)
    expect((await app.inject({ method: 'GET', url: '/api/crm/nvizor-free', headers: auth })).statusCode).toBe(401)
    const member = await loginAs('member', 'm@m.ru')
    expect((await list(member)).statusCode).toBe(403)
    expect((await app.inject({ method: 'DELETE', url: '/api/crm/nvizor-free/1', headers: { cookie: member } })).statusCode).toBe(403)
  })

  it('список: свежие сверху, без хешей и координат, только счётчики', async () => {
    await makeApp()
    const cookie = await loginAs('admin', 'a@a.ru')
    await push()
    await push({ recordId: 'rec-2', clientName: 'Сидорова Анна', clientPhone: '+7 999 111-22-33', usedAt: '2026-09-29T10:00:00.000Z' })
    const res = await list(cookie)
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.total).toBe(2)
    expect(body.items.map((r) => r.recordId)).toEqual(['rec-2', 'rec-1'])
    expect(body.items[1]).toMatchObject({ clientName: 'Петров Пётр', phoneKey: '9210000001', photoCount: 2, locationCount: 1, devices: ['apple|iphone 15'] })
    expect(body.items[1].photoHashes).toBeUndefined()
    expect(body.items[1].locations).toBeUndefined()
  })

  it('поиск по имени (регистр, ё) и по цифрам телефона', async () => {
    await makeApp()
    const cookie = await loginAs('admin', 'a@a.ru')
    await push()
    await push({ recordId: 'rec-2', clientName: 'Сидорова Анна', clientPhone: '+7 999 111-22-33' })
    expect((await list(cookie, 'петров петр')).json().items.map((r) => r.recordId)).toEqual(['rec-1'])
    expect((await list(cookie, '111-22')).json().items.map((r) => r.recordId)).toEqual(['rec-2'])
    expect((await list(cookie, 'нет такого')).json().items).toEqual([])
  })

  it('удаление: запись исчезает и из поиска приложения, в журнале без ПДн; повтор — 404', async () => {
    await makeApp()
    const cookie = await loginAs('admin', 'a@a.ru')
    await push()
    const [{ id }] = (await list(cookie)).json().items
    const del = await app.inject({ method: 'DELETE', url: `/api/crm/nvizor-free/${id}`, headers: { cookie } })
    expect(del.statusCode).toBe(200)
    expect((await search({ clientPhone: '+7 921 000-00-01' })).json().records).toEqual([])
    const log = await app.db.prepare("SELECT * FROM audit_log WHERE entity = 'nvizor_free_reports'").all()
    expect(log).toHaveLength(1)
    // Только номер акта (ADR-038): ни номера записи CRM, ни номера записи приложения; оба — только в выгрузке акта.
    expect(log[0].detail).toMatch(/^удаление записи NVizor Free; акт № \d+$/)
    expect(log[0].entity_id).toBeNull()
    const actLog = JSON.parse((await app.db.prepare('SELECT log FROM destruction_acts').get()).log)
    expect(actLog.map((e) => e.detail ?? e.text ?? JSON.stringify(e)).join(' ')).toContain('record rec-1')
    expect((await app.inject({ method: 'DELETE', url: `/api/crm/nvizor-free/${id}`, headers: { cookie } })).statusCode).toBe(404)
    expect((await app.inject({ method: 'DELETE', url: '/api/crm/nvizor-free/abc', headers: { cookie } })).statusCode).toBe(400)
  })

  // Удаление записи NVizor Free — с актом; срок хранения записи без карточки — 3 года после выдачи отчёта (задание сайта 2026-12-15, ADR-037).
  describe('NVizor Free: акты и срок хранения', () => {
    const acts = () => app.db.prepare('SELECT * FROM destruction_acts ORDER BY id').all()
    const records = async () => (await app.db.prepare('SELECT record_id FROM nvizor_free_reports ORDER BY id').all()).map((r) => r.record_id)

    it('удаление сотрудником: акт «не нужны для целей», в акте нет имени и телефона', async () => {
      await makeApp()
      const cookie = await loginAs('admin', 'a@a.ru')
      await push()
      const [{ id }] = (await list(cookie)).json().items
      expect((await app.inject({ method: 'DELETE', url: `/api/crm/nvizor-free/${id}`, headers: { cookie } })).statusCode).toBe(200)
      const [act] = await acts()
      expect(act).toMatchObject({ reason: 'free_staff', signed_at: null })
      const [item] = JSON.parse(act.cards)
      expect(item).toMatchObject({ kind: 'free', id, used_at: '2026-09-28' })
      expect(JSON.parse(act.categories)).toEqual(['фамилия, имя (как указаны в обращении)', 'номер телефона', expect.stringMatching(/^сведения о бесплатной проверке NVizor Free/)])
      expect(JSON.stringify(act)).not.toMatch(/Петров|921|59\.93/)
      expect(JSON.parse(act.performers)).toEqual([expect.objectContaining({ email: 'a@a.ru' })])
      const view = (await app.inject({ method: 'GET', url: `/api/crm/acts/${act.id}`, headers: { cookie } })).json().item
      expect(view.items[0].label).toBe(`запись NVizor Free № ${id}, отчёт выдан 28.09.2026`)
    })

    it('срок: запись без карточки старше 3 лет после выдачи отчёта удаляется ночью с актом; свежая и с карточкой — остаются', async () => {
      await makeApp()
      await push({ recordId: 'old', usedAt: '2023-12-01T10:00:00.000Z' })
      await push({ recordId: 'old-client', clientPhone: '+7 999 111-22-33', usedAt: '2023-12-01T10:00:00.000Z' })
      await push({ recordId: 'fresh', clientPhone: '+7 999 222-33-44', usedAt: '2024-01-10T10:00:00.000Z' })
      // Срок считается от меньшей даты: время записи в CRM тоже «старое» (как будто запись пришла тогда же).
      await app.db.prepare("UPDATE nvizor_free_reports SET created_at = '2023-12-01T10:00:05.000Z' WHERE record_id IN ('old', 'old-client')").run()
      // У второй записи есть карточка с тем же телефоном — запись живёт вместе с карточкой.
      await app.db.prepare("INSERT INTO contacts (name, phone, project_id, created_at, updated_at) VALUES ('ТЕСТ Клиент', '+79991112233', 2, ?, ?)").run(now(), now())
      const res = await app.runRetentionSweep({ today: '2026-12-15' })
      expect(res.freeExpired).toBe(1)
      expect(await records()).toEqual(['old-client', 'fresh'])
      const [act] = await acts()
      expect(act.reason).toBe('free_retention')
      expect(JSON.parse(act.performers)).toEqual([{ system: true }])
      expect((await app.db.prepare("SELECT detail, user_email FROM audit_log WHERE entity = 'nvizor_free_reports'").get())).toMatchObject({ user_email: 'system', detail: expect.stringMatching(/по сроку хранения: 3 года после выдачи отчёта; акт № \d+$/) })
      // Дата «выдан» из будущего срок не продлевает — считается по времени записи в CRM.
      await app.db.prepare("UPDATE nvizor_free_reports SET used_at = '2099-01-01T00:00:00.000Z', created_at = '2023-01-01T00:00:00.000Z' WHERE record_id = 'fresh'").run()
      expect((await app.runRetentionSweep({ today: '2026-12-15' })).freeExpired).toBe(1)
      expect(await records()).toEqual(['old-client'])
    })

    it('восстановление базы вернуло удалённую запись — удаляется снова по акту; новая запись с тем же номером — нет', async () => {
      await makeApp()
      const cookie = await loginAs('admin', 'a@a.ru')
      await push()
      const row = await app.db.prepare('SELECT * FROM nvizor_free_reports').get()
      await app.inject({ method: 'DELETE', url: `/api/crm/nvizor-free/${row.id}`, headers: { cookie } })
      const cols = Object.keys(row)
      const restore = (r) => app.db.prepare(`INSERT INTO nvizor_free_reports (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`).run(...cols.map((c) => r[c]))
      await restore(row)
      expect((await app.replayErasures()).free).toBe(1)
      expect(await records()).toEqual([])
      expect((await acts()).map((a) => a.reason)).toEqual(['free_staff', 'restore'])
      // Тот же номер, но другая запись (другое время создания) — не трогаем.
      await restore({ ...row, created_at: '2026-12-15T00:00:00.000Z' })
      expect((await app.replayErasures()).free).toBe(0)
      expect(await records()).toEqual(['rec-1'])
    })
  })
  it('при старте старые записи журнала об удалении NVizor Free теряют номера записей (ADR-038)', async () => {
    await makeApp()
    const ins = (entityId, detail) => app.db.prepare("INSERT INTO audit_log (user_email, action, entity, entity_id, detail, created_at) VALUES (?, 'delete', 'nvizor_free_reports', ?, ?, ?)").run('admin', entityId, detail, now())
    await ins(5, 'record rec-1; акт № 3')
    await ins(6, 'record rec-2')
    await ins(null, 'удаление записи NVizor Free; акт № 4')
    expect(await scrubNvizorFreeAudit(app.db)).toBe(2)
    expect(await scrubNvizorFreeAudit(app.db)).toBe(0)
    const rows = await app.db.prepare("SELECT entity_id, detail FROM audit_log WHERE entity = 'nvizor_free_reports' ORDER BY id").all()
    expect(rows).toEqual([
      { entity_id: null, detail: 'удаление записи NVizor Free; акт № 3' },
      { entity_id: null, detail: 'удаление записи NVizor Free' },
      { entity_id: null, detail: 'удаление записи NVizor Free; акт № 4' },
    ])
  })

  // Запрос ПДн человека, у которого в CRM только записи NVizor Free, без карточки (ADR-038, задание сайта 2026-12-16).
  describe('NVizor Free: запрос ПДн без карточки', () => {
    const crm = (cookie, method, url, payload) => app.inject({ method, url, payload, headers: { cookie } })
    const newRequest = async (cookie, over = {}) => (await crm(cookie, 'POST', '/api/crm/pd-requests', { kind: 'delete', requester: 'ТЕСТ звонок', project: 'nevarium-vizor', ...over })).json().id
    const records = async () => (await app.db.prepare('SELECT record_id FROM nvizor_free_reports ORDER BY id').all()).map((r) => r.record_id)

    it('привязка по телефону, подтверждение звонком, удаление всех записей одним актом запроса; журнал — только число и акт', async () => {
      await makeApp()
      const cookie = await loginAs('admin', 'a@a.ru')
      await push()
      await push({ recordId: 'rec-2', usedAt: '2026-10-01T10:00:00.000Z' })
      await push({ recordId: 'other', clientPhone: '+7 999 555-00-00' })
      const id = await newRequest(cookie)
      // Ручной запрос рождается подтверждённым; привязка телефона сбрасывает подтверждение — оно было не про эти записи.
      const link = await crm(cookie, 'PATCH', `/api/crm/pd-requests/${id}`, { free_phone: '8 (921) 000-00-01' })
      expect(link.statusCode, link.body).toBe(200)
      const row = await app.db.prepare('SELECT status, free_phone, verified_at FROM pd_requests WHERE id = ?').get(id)
      expect(row).toEqual({ status: 'pending_unverified', free_phone: '9210000001', verified_at: null })
      const listed = (await crm(cookie, 'GET', '/api/crm/pd-requests')).json().items.find((r) => r.id === id)
      expect(listed.free_count).toBe(2)
      // Без подтверждения — не удалить; подтверждают звонком или сообщением, не почтой (адреса у CRM нет).
      expect((await crm(cookie, 'PATCH', `/api/crm/pd-requests/${id}`, { status: 'done', erase: true })).json().error).toBe('not_verified')
      expect((await crm(cookie, 'PATCH', `/api/crm/pd-requests/${id}`, { status: 'new', verify_method: 'email' })).json().error).toBe('verify_method_required')
      expect((await crm(cookie, 'PATCH', `/api/crm/pd-requests/${id}`, { status: 'new', verify_method: 'call' })).statusCode).toBe(200)
      const done = await crm(cookie, 'PATCH', `/api/crm/pd-requests/${id}`, { status: 'done', erase: true })
      expect(done.statusCode, done.body).toBe(200)
      expect(done.json()).toMatchObject({ ok: true, erased: true, actId: expect.any(Number) })
      expect(await records()).toEqual(['other'])

      const acts = await app.db.prepare('SELECT * FROM destruction_acts').all()
      expect(acts).toHaveLength(1)
      expect(acts[0]).toMatchObject({ reason: 'request_delete', pd_request_id: id })
      expect(JSON.parse(acts[0].cards).map((c) => c.kind)).toEqual(['free', 'free'])
      expect(JSON.stringify(acts[0])).not.toMatch(/Петров|59\.93/)
      const req = await app.db.prepare('SELECT status, outcome, erased_at, free_phone, note, requester FROM pd_requests WHERE id = ?').get(id)
      expect(req).toMatchObject({ status: 'done', outcome: 'erased', free_phone: '', note: '', requester: 'ТЕСТ звонок' })
      expect(req.erased_at).toBeTruthy()
      const log = await app.db.prepare("SELECT entity_id, detail FROM audit_log WHERE entity = 'nvizor_free_reports'").all()
      expect(log).toEqual([{ entity_id: null, detail: `удаление записей NVizor Free по запросу ПДн; записей: 2; акт № ${acts[0].id}` }])
      expect(acts[0].log).toContain('record rec-2')
    })

    it('отказы: чужой проект, нет записей, есть карточка, кривой телефон, карточка и записи вместе; «узнать» — не удалить', async () => {
      await makeApp()
      const cookie = await loginAs('admin', 'a@a.ru')
      await push()
      const err = async (id, body) => (await crm(cookie, 'PATCH', `/api/crm/pd-requests/${id}`, body)).json().error
      const lab = await newRequest(cookie, { project: 'nevarium1' })
      expect(await err(lab, { free_phone: '+7 921 000-00-01' })).toBe('free_wrong_project')
      const id = await newRequest(cookie)
      expect(await err(id, { free_phone: '+7 921 999-99-99' })).toBe('no_free_records')
      expect(await err(id, { free_phone: '123' })).toBe('bad_phone')
      const card = (await crm(cookie, 'POST', '/api/crm/contacts', { name: 'ТЕСТ Клиент', phone: '+7 921 000-00-01', project_id: 'nevarium-vizor' })).json().item
      expect(await err(id, { free_phone: '+7 921 000-00-01' })).toBe('free_has_card')
      await crm(cookie, 'DELETE', `/api/crm/contacts/${card.id}`)
      // Удаление карточки уносит и записи NVizor с её телефоном — заводим запись заново.
      await push({ recordId: 'rec-3' })
      const other = (await crm(cookie, 'POST', '/api/crm/contacts', { name: 'ТЕСТ Другой', project_id: 'nevarium-vizor' })).json().item
      expect(await err(id, { free_phone: '+7 921 000-00-01', contact_id: other.id })).toBe('contact_and_free')
      const ask = await newRequest(cookie, { kind: 'access' })
      expect((await crm(cookie, 'PATCH', `/api/crm/pd-requests/${ask}`, { free_phone: '+7 921 000-00-01' })).statusCode).toBe(200)
      await crm(cookie, 'PATCH', `/api/crm/pd-requests/${ask}`, { status: 'new', verify_method: 'message' })
      expect(await err(ask, { status: 'done', erase: true })).toBe('kind_not_erasable')
      // Закрыли без удаления — телефон из запроса стирается.
      expect((await crm(cookie, 'PATCH', `/api/crm/pd-requests/${ask}`, { status: 'done', outcome: 'provided' })).statusCode).toBe(200)
      expect((await app.db.prepare('SELECT free_phone FROM pd_requests WHERE id = ?').get(ask)).free_phone).toBe('')
    })
  })
})
