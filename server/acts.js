// Акты об уничтожении персональных данных (ADR-036; задание сайта 2026-12-14; приказ РКН от 28.10.2022 № 179).
//
// При автоматизированной обработке уничтожение подтверждают акт и выгрузка из журнала (п. 2 приказа), что в них должно
// быть — п. 3 и 5, недостающее в выгрузке вносится в акт (п. 6), хранить 3 года с даты уничтожения (п. 8). CRM составляет
// акт сама при каждом удалении карточки (eraseContact в app.js):
//   - по требованию субъекта — отдельный акт на запрос, сведения о человеке — контакт из запроса (pd_requests.requester);
//   - по сроку хранения, удаление сотрудником, остатки обезличивания, повтор после восстановления — один акт за сутки на
//     причину, сведения о человеке — только номер карточки (решение владельца: меньше ПДн).
// Подписывает владелец (электронной подписью или на бумаге) и хранит подписанный экземпляр у себя; CRM хранит текст акта
// и отметку о подписи. В акте нет ПДн, кроме контакта заявителя из запроса. Акты — вне дампа и вне импорта: восстановление
// базы не должно ни стереть их, ни вернуть удалённое (по актам CRM удаляет вернувшиеся карточки снова — replay в app.js).
// Копия каждого акта — в хранилище S3 (acts/<uid>.json): после восстановления базы из бэкапа Timeweb акты возвращаются
// из копий (restoreActsFromStorage), и удаления повторяются.

import crypto from 'node:crypto'
import { addWorkdays } from './db.js'
import { nvizorPhoneKey } from './nvizor.js'

export const ACT_PREFIX = 'acts/'
export const ACT_KEEP_YEARS = 3

/** Причина уничтожения (п. 3 «з» приказа) — код в базе, подпись в акте. */
export const ACT_REASONS = {
  request_delete: 'требование субъекта персональных данных об уничтожении его персональных данных',
  request_stop: 'отзыв субъектом персональных данных согласия на обработку (требование прекратить обработку)',
  retention: 'истечение срока хранения: 3 года после последнего обращения клиента',
  staff: 'персональные данные не нужны для целей обработки (карточка удалена сотрудником: ошибочная, тестовая или спам-заявка)',
  legacy: 'исполнение ранее полученных требований: удаление карточек, обезличенных до перехода на удаление',
  restore: 'повторное уничтожение после восстановления базы данных из резервной копии или выгрузки',
}

export const ACT_SIGN_METHODS = { ep: 'усиленной электронной подписью', paper: 'на бумаге (собственноручно)' }

export const SYSTEM_CRM = 'Невариум CRM — база данных PostgreSQL (Timeweb Cloud, Россия)'
export const SYSTEM_S3 = 'Хранилище файлов Невариум CRM — объектное хранилище S3 (Timeweb Cloud, Россия)'

/** Способ уничтожения (п. 3 «ж»). */
export const DESTRUCTION_METHOD = 'Программное удаление записей из базы данных CRM средствами СУБД (SQL DELETE) без возможности '
  + 'восстановления средствами CRM; файлы — удаление объектов из хранилища S3 (очередь удаления CRM, в течение нескольких минут). '
  + 'Копии в резервных копиях хостинга удаляются по истечении срока хранения копий; при восстановлении базы из копии CRM '
  + 'по актам удаляет эти данные повторно.'

/** Категории ПДн (п. 3 «г»): код → подпись. Порядок — порядок в акте. */
export const ACT_CATEGORIES = {
  name: 'фамилия, имя (как указаны в обращении)',
  phone: 'номер телефона',
  email: 'адрес электронной почты',
  messenger: 'имя пользователя в мессенджере',
  card: 'прочие сведения карточки клиента (компания, заметка)',
  deals: 'сведения о заявках и сделках (текст обращения, тариф, контакт для счёта, сумма, источник обращения)',
  history: 'история обращений и задачи по клиенту (звонки, встречи, письма, сообщения, заметки)',
  consents: 'сведения о согласиях на обработку персональных данных (текст и дата согласия, контакт)',
  access: 'сведения о тарифах, проверках и ссылках в личный кабинет',
  identities: 'идентификатор аккаунта Яндекс ID / VK ID',
  lead_photos: 'фотографии из заявки (с метаданными, в том числе координатами съёмки)',
  stage_files: 'фото и видео этапов строительства, загруженные клиентом',
  reports: 'отчёты о проверке (PDF)',
  free_reports: 'записи о проверках по тарифу Free приложения NVizor',
  emails: 'сведения о письмах клиенту (адрес и дата отправки)',
}

const parseList = (s) => { try { const v = JSON.parse(s || '[]'); return Array.isArray(v) ? v : [] } catch { return [] } }
const ruDate = (iso) => { const d = String(iso || '').slice(0, 10); return d.length === 10 ? `${d.slice(8, 10)}.${d.slice(5, 7)}.${d.slice(0, 4)}` : d }
const mskDate = (iso) => {
  const ms = Date.parse(iso)
  return Number.isFinite(ms) ? new Date(ms + 3 * 3600e3).toISOString().slice(0, 10) : String(iso || '').slice(0, 10)
}
/** Объединить списки без повторов, сохраняя порядок образца (order) — для категорий и систем суточного акта. */
const union = (a, b, order) => {
  const all = [...new Set([...a, ...b])]
  return order ? all.sort((x, y) => order.indexOf(x) - order.indexOf(y)) : all
}
const CATEGORY_ORDER = Object.values(ACT_CATEGORIES)
const SYSTEM_ORDER = [SYSTEM_CRM, SYSTEM_S3]

/**
 * Что есть о человеке в карточке — ДО удаления: категории для акта и число файлов (хранилище S3 — вторая система).
 * c — строка contacts целиком.
 */
export async function collectErasureFacts(tx, c) {
  const n = async (sql, ...a) => Number((await tx.prepare(sql).get(...a))?.c || 0)
  const has = []
  if (String(c.name || '').trim()) has.push('name')
  if (String(c.phone || '').trim()) has.push('phone')
  if (String(c.email || '').trim()) has.push('email')
  if (String(c.messenger || '').trim()) has.push('messenger')
  if (String(c.company || '').trim() || String(c.note || '').trim()) has.push('card')
  const deals = await n('SELECT COUNT(*) c FROM deals WHERE contact_id = ?', c.id)
  if (deals) has.push('deals')
  if (await n('SELECT COUNT(*) c FROM interactions WHERE contact_id = ?', c.id) + await n('SELECT COUNT(*) c FROM tasks WHERE contact_id = ?', c.id)) has.push('history')
  if (await n('SELECT COUNT(*) c FROM consents WHERE contact_id = ?', c.id)) has.push('consents')
  if (await n('SELECT COUNT(*) c FROM entitlements WHERE contact_id = ?', c.id) + await n('SELECT COUNT(*) c FROM entitlement_checks WHERE contact_id = ?', c.id)
    + await n('SELECT COUNT(*) c FROM client_links WHERE contact_id = ?', c.id)) has.push('access')
  if (await n('SELECT COUNT(*) c FROM client_identities WHERE contact_id = ?', c.id)) has.push('identities')
  const photos = await n('SELECT COUNT(*) c FROM lead_photos WHERE contact_id = ?', c.id)
  const stage = await n('SELECT COUNT(*) c FROM upload_files WHERE contact_id = ?', c.id)
  const reports = await n('SELECT COUNT(*) c FROM reports WHERE contact_id = ?', c.id)
  if (photos) has.push('lead_photos')
  if (stage) has.push('stage_files')
  if (reports) has.push('reports')
  const key = nvizorPhoneKey(c.phone)
  if (key && await n('SELECT COUNT(*) c FROM nvizor_free_reports WHERE phone_key = ?', key)) has.push('free_reports')
  if (await n('SELECT COUNT(*) c FROM client_emails WHERE contact_id = ?', c.id)) has.push('emails')
  const files = photos + stage + reports
  return {
    categories: has.map((k) => ACT_CATEGORIES[k]),
    systems: files ? [SYSTEM_CRM, SYSTEM_S3] : [SYSTEM_CRM],
    deals,
    files,
  }
}

const newUid = () => crypto.randomBytes(16).toString('hex')

// Задача «Подписать» — общая (без контакта), видна в любом проекте. Заголовок однозначен: задачи входят в дамп, после
// импорта номер задачи в акте может указывать на чужую — поэтому закрываем и удаляем только задачу с этим заголовком.
const signTaskTitle = (act) => `Подписать акт об уничтожении ПДн № ${act.id} от ${ruDate(act.act_date)} (Права ПДн → Акты)`

async function createSignTask(tx, act, ts) {
  const due = addWorkdays(act.act_date, 3)
  const info = await tx.prepare('INSERT INTO tasks (title, due_date, created_at, updated_at, created_by) VALUES (?, ?, ?, ?, NULL) RETURNING id')
    .run(signTaskTitle(act), due, ts, ts)
  await tx.prepare('UPDATE destruction_acts SET sign_task_id = ? WHERE id = ?').run(info.lastInsertRowid, act.id)
}

/** После восстановления базы: у каждого неподписанного акта — своя задача «Подписать» (импорт заменяет все задачи). */
export async function ensureSignTasks(tx, ts) {
  let created = 0
  for (const a of await tx.prepare('SELECT id, act_date, sign_task_id FROM destruction_acts WHERE signed_at IS NULL ORDER BY id').all()) {
    const t = a.sign_task_id ? await tx.prepare('SELECT id FROM tasks WHERE id = ? AND title = ?').get(a.sign_task_id, signTaskTitle(a)) : null
    if (t) continue
    const same = await tx.prepare('SELECT id FROM tasks WHERE title = ?').get(signTaskTitle(a))
    if (same) await tx.prepare('UPDATE destruction_acts SET sign_task_id = ? WHERE id = ?').run(same.id, a.id)
    else { await createSignTask(tx, a, ts); created++ }
  }
  return created
}

async function insertAct(tx, a, ts) {
  const info = await tx.prepare(`INSERT INTO destruction_acts (uid, act_date, reason, pd_request_id, pd_request_created_at, subject, cards,
    categories, systems, log, destroyed_by, note, source_key, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`)
    .run(a.uid || newUid(), a.act_date, a.reason, a.pd_request_id ?? null, a.pd_request_created_at ?? null, a.subject || '',
      JSON.stringify(a.cards || []), JSON.stringify(a.categories || []), JSON.stringify(a.systems || []), JSON.stringify(a.log || []),
      a.destroyed_by || '', a.note || '', a.source_key ?? null, ts, ts)
  const act = { ...a, id: info.lastInsertRowid }
  await createSignTask(tx, act, ts)
  return act.id
}

/**
 * Записать удаление карточки в акт (та же транзакция, что удаление). По запросу — новый акт; иначе — дописать в
 * неподписанный акт этого дня с той же причиной (SELECT … FOR UPDATE: два удаления подряд не теряют строки друг друга)
 * или завести новый. Возвращает номер акта. Запись журнала добавляет appendActLog — после audit(), где уже есть номер акта.
 */
export async function recordErasure(tx, { reason, actDate, card, facts, pdRequest = null, destroyedBy, ts }) {
  if (pdRequest) {
    return insertAct(tx, {
      act_date: actDate, reason, pd_request_id: pdRequest.id, pd_request_created_at: pdRequest.created_at,
      subject: pdRequest.requester || '', cards: [card], categories: facts.categories, systems: facts.systems, destroyed_by: destroyedBy,
    }, ts)
  }
  const open = (await tx.prepare(`SELECT * FROM destruction_acts WHERE act_date = ? AND reason = ? AND pd_request_id IS NULL
    AND signed_at IS NULL AND source_key IS NULL ORDER BY id FOR UPDATE`).all(actDate, reason)).pop()
  if (!open) {
    return insertAct(tx, { act_date: actDate, reason, cards: [card], categories: facts.categories, systems: facts.systems, destroyed_by: destroyedBy }, ts)
  }
  const by = union(String(open.destroyed_by || '').split('; ').filter(Boolean), [destroyedBy].filter(Boolean))
  await tx.prepare(`UPDATE destruction_acts SET cards = ?, categories = ?, systems = ?, destroyed_by = ?, updated_at = ?, backed_up_at = NULL WHERE id = ?`)
    .run(JSON.stringify([...parseList(open.cards), card]), JSON.stringify(union(parseList(open.categories), facts.categories, CATEGORY_ORDER)),
      JSON.stringify(union(parseList(open.systems), facts.systems, SYSTEM_ORDER)), by.join('; '), ts, open.id)
  return open.id
}

/** Выгрузка из журнала (п. 5): запись журнала об удалении — в акт. */
export async function appendActLog(tx, actId, entry, ts) {
  const row = await tx.prepare('SELECT log FROM destruction_acts WHERE id = ? FOR UPDATE').get(actId)
  if (!row) return
  await tx.prepare('UPDATE destruction_acts SET log = ?, updated_at = ?, backed_up_at = NULL WHERE id = ?')
    .run(JSON.stringify([...parseList(row.log), entry]), ts, actId)
}

/** Акт в виде для API и печати. signer — реквизиты из настроек (у подписанного — снимок на момент подписи). */
export function actView(row, settings = {}) {
  let snap = null
  try { snap = row.signer ? JSON.parse(row.signer) : null } catch { snap = null }
  const signer = snap || {
    operator: settings['act.operator'] || '', address: settings['act.address'] || '', name: settings['act.signer_name'] || '', position: settings['act.signer_position'] || '',
  }
  return {
    id: row.id,
    uid: row.uid,
    actDate: row.act_date,
    reason: row.reason,
    reasonText: ACT_REASONS[row.reason] || row.reason,
    pdRequestId: row.pd_request_id,
    subject: row.subject,
    cards: parseList(row.cards),
    categories: parseList(row.categories),
    systems: parseList(row.systems),
    method: DESTRUCTION_METHOD,
    log: parseList(row.log),
    destroyedBy: row.destroyed_by,
    note: row.note,
    signedAt: row.signed_at,
    signedMethod: row.signed_method,
    signedMethodText: ACT_SIGN_METHODS[row.signed_method] || '',
    signer,
    backedUp: Boolean(row.backed_up_at),
    keepUntil: `${Number(String(row.act_date).slice(0, 4)) + ACT_KEEP_YEARS}${String(row.act_date).slice(4, 10)}`,
    createdAt: row.created_at,
  }
}

/** Отметить акт подписанным: снимок реквизитов, задача «Подписать» закрывается. Ошибка — строкой-кодом. */
export async function signAct(tx, id, method, user, settings, ts) {
  if (!ACT_SIGN_METHODS[method]) return { error: 'bad_method' }
  const signer = { operator: settings['act.operator'], address: settings['act.address'], name: settings['act.signer_name'], position: settings['act.signer_position'] }
  if (!signer.operator || !signer.address || !signer.name || !signer.position) return { error: 'signer_required' }
  const row = await tx.prepare('SELECT * FROM destruction_acts WHERE id = ? FOR UPDATE').get(id)
  if (!row) return { error: 'not_found' }
  if (row.signed_at) return { error: 'already_signed' }
  await tx.prepare(`UPDATE destruction_acts SET signed_at = ?, signed_method = ?, signed_by = ?, signer = ?, updated_at = ?, backed_up_at = NULL WHERE id = ?`)
    .run(ts, method, user.id ?? null, JSON.stringify(signer), ts, id)
  await tx.prepare('UPDATE tasks SET done = 1, done_at = ?, updated_at = ? WHERE title = ? AND done = 0').run(ts, ts, signTaskTitle(row))
  return { ok: true }
}

// Копия в хранилище — всё, кроме локальных ссылок (номер задачи) и отметки о самой копии.
const storageCopy = (row) => {
  const { sign_task_id: _t, backed_up_at: _b, ...rest } = row
  return rest
}

/** Фон: копии новых и изменённых актов — в S3. Сбой не страшен: backed_up_at остаётся пустым, следующий проход повторит. */
export async function backupActs({ db, s3, now, log }) {
  if (!s3?.configured || typeof s3.put !== 'function') return 0
  const rows = await db.prepare('SELECT * FROM destruction_acts WHERE backed_up_at IS NULL ORDER BY id').all()
  let done = 0
  for (const row of rows.slice(0, 20)) {
    try {
      await s3.put(`${ACT_PREFIX}${row.uid}.json`, Buffer.from(JSON.stringify(storageCopy(row))), 'application/json')
    } catch (err) {
      log?.warn?.({ code: err?.code }, 'acts: copy to storage failed')
      break
    }
    // updated_at в условии: акт, дописанный за время отправки, останется без отметки и уедет снова.
    const res = await db.prepare('UPDATE destruction_acts SET backed_up_at = ? WHERE id = ? AND updated_at = ?').run(now(), row.id, row.updated_at)
    if (res?.changes) done++
  }
  return done
}

/**
 * После восстановления базы из бэкапа Timeweb: акты, которых нет в базе, — из копий в S3 (номер акта прежний, если свободен).
 * Вызывается при старте до повтора удалений. Возвращает число возвращённых актов.
 */
export async function restoreActsFromStorage({ db, s3, withMutation, now, log, resync }) {
  if (!s3?.configured || typeof s3.list !== 'function') return 0
  const keys = await s3.list(ACT_PREFIX)
  const have = new Set((await db.prepare('SELECT uid FROM destruction_acts').all()).map((r) => r.uid))
  let restored = 0
  for (const key of keys) {
    const uid = key.slice(ACT_PREFIX.length).replace(/\.json$/, '')
    if (!/^[a-f0-9]{32}$/.test(uid) || have.has(uid)) continue
    const buf = await s3.get(key)
    if (!buf) continue
    let a
    try { a = JSON.parse(buf.toString('utf8')) } catch { continue }
    if (!a || a.uid !== uid || !a.act_date || !ACT_REASONS[a.reason]) continue
    await withMutation(async (tx) => {
      if (await tx.prepare('SELECT id FROM destruction_acts WHERE uid = ?').get(uid)) return
      if (a.source_key && await tx.prepare('SELECT id FROM destruction_acts WHERE source_key = ?').get(a.source_key)) return
      const idFree = Number.isInteger(a.id) && !(await tx.prepare('SELECT id FROM destruction_acts WHERE id = ?').get(a.id))
      const cols = ['uid', 'act_date', 'reason', 'pd_request_id', 'pd_request_created_at', 'subject', 'cards', 'categories', 'systems', 'log',
        'destroyed_by', 'note', 'source_key', 'signed_at', 'signed_method', 'signed_by', 'signer', 'created_at', 'updated_at']
      const vals = cols.map((c) => (a[c] === undefined ? null : a[c]))
      const defaults = { subject: '', cards: '[]', categories: '[]', systems: '[]', log: '[]', destroyed_by: '', note: '', signed_method: '', signer: '' }
      cols.forEach((c, i) => { if (vals[i] === null && c in defaults) vals[i] = defaults[c] })
      const all = idFree ? ['id', ...cols, 'backed_up_at'] : [...cols, 'backed_up_at']
      const info = await tx.prepare(`INSERT INTO destruction_acts (${all.join(', ')}) VALUES (${all.map(() => '?').join(', ')}) RETURNING id`)
        .run(...(idFree ? [a.id] : []), ...vals, now())
      const act = { id: info.lastInsertRowid, act_date: a.act_date }
      // Задача «Подписать» могла вернуться вместе с базой — вторую не заводим.
      if (!a.signed_at) {
        const task = await tx.prepare('SELECT id FROM tasks WHERE title = ?').get(signTaskTitle(act))
        if (task) await tx.prepare('UPDATE destruction_acts SET sign_task_id = ? WHERE id = ?').run(task.id, act.id)
        else await createSignTask(tx, act, now())
      }
      restored++
    })
  }
  if (restored) {
    await resync?.()
    log?.info?.({ restored }, 'acts restored from storage')
  }
  return restored
}

const AUDIT_ERASE_REQUEST = 'исполнение запроса субъекта ПДн: удаление'
const AUDIT_LEGACY = 'удаление карточки, обезличенной раньше'
const AUDIT_RETENTION = 'удаление по сроку хранения'
const logEntryOf = (r) => ({ at: r.created_at, by: r.user_email || 'system', action: 'удаление карточки клиента', detail: r.detail || '' })
const BACKFILL_NOTE = 'Акт составлен задним числом при введении актов (ADR-036) по записи запроса и журнала действий CRM. Номер карточки '
  + 'и точный состав данных не сохранились: удаление прошло до введения актов. Перечень категорий — по составу карточки CRM.'

/**
 * Акты за удаления до ADR-036 (идемпотентно, по source_key): запросы с erased_at — с контактом из запроса; удаления
 * из карточки без запроса; ночная уборка 13.12 — один акт за день и причину, без номеров карточек. Только моложе 3 лет:
 * старше — акт уже не нужен (п. 8), а уборка его сразу удалила бы.
 */
export async function backfillActs({ db, withMutation, now, cutoff }) {
  const auditRows = (await db.prepare(`SELECT id, user_email, detail, created_at FROM audit_log WHERE action = 'delete' AND entity = 'contacts'
    ORDER BY id`).all()).filter((r) => !String(r.detail || '').includes('акт №') && mskDate(r.created_at) >= cutoff)
  const known = new Set((await db.prepare('SELECT source_key FROM destruction_acts WHERE source_key IS NOT NULL').all()).map((r) => r.source_key))
  const linked = new Set((await db.prepare('SELECT pd_request_id FROM destruction_acts WHERE pd_request_id IS NOT NULL').all()).map((r) => Number(r.pd_request_id)))
  const used = new Set()
  const allCategories = Object.values(ACT_CATEGORIES)
  let created = 0
  const make = async (a) => {
    if (known.has(a.source_key)) return
    await withMutation(async (tx) => {
      if (await tx.prepare('SELECT id FROM destruction_acts WHERE source_key = ?').get(a.source_key)) return
      await insertAct(tx, { categories: allCategories, systems: [SYSTEM_CRM, SYSTEM_S3], note: BACKFILL_NOTE, destroyed_by: '', ...a }, now())
      created++
    })
  }
  const requests = await db.prepare('SELECT id, kind, requester, created_at, erased_at FROM pd_requests WHERE erased_at IS NOT NULL ORDER BY id').all()
  for (const r of requests) {
    if (mskDate(r.erased_at) < cutoff) continue
    const at = Date.parse(r.erased_at)
    const match = auditRows.find((x) => !used.has(x.id) && String(x.detail).startsWith(AUDIT_ERASE_REQUEST) && Math.abs(Date.parse(x.created_at) - at) < 120_000)
    // Запись журнала запроса, у которого акт уже есть, тоже занята — иначе при следующем старте она получила бы свой акт.
    if (match) used.add(match.id)
    if (linked.has(Number(r.id))) continue
    await make({
      source_key: `pd:${r.id}`, act_date: mskDate(r.erased_at), reason: r.kind === 'stop' ? 'request_stop' : 'request_delete',
      pd_request_id: r.id, pd_request_created_at: r.created_at, subject: r.requester || '', log: match ? [logEntryOf(match)] : [],
    })
  }
  // Удаление по требованию из карточки (ADR-035) запрос не заводило: сведений о заявителе нет — так и пишем.
  for (const x of auditRows) {
    if (used.has(x.id) || !String(x.detail).startsWith(AUDIT_ERASE_REQUEST)) continue
    used.add(x.id)
    await make({
      source_key: `audit:${x.id}`, act_date: mskDate(x.created_at), reason: 'request_delete',
      subject: 'не сохранился: удаление выполнено из карточки клиента без регистрации запроса (до введения актов)', log: [logEntryOf(x)],
    })
  }
  // Ночная уборка: один акт на день и причину.
  const groups = new Map()
  for (const x of auditRows) {
    const d = String(x.detail)
    const reason = d.startsWith(AUDIT_LEGACY) ? 'legacy' : d.startsWith(AUDIT_RETENTION) ? 'retention' : null
    if (!reason) continue
    const key = `audit:${reason}:${mskDate(x.created_at)}`
    if (!groups.has(key)) groups.set(key, { reason, date: mskDate(x.created_at), rows: [] })
    groups.get(key).rows.push(x)
  }
  for (const [key, g] of groups) {
    await make({
      source_key: key, act_date: g.date, reason: g.reason, destroyed_by: 'CRM, ночная уборка (автоматически)', log: g.rows.map(logEntryOf),
      note: `Карточек удалено: ${g.rows.length} (по записям журнала). ${BACKFILL_NOTE}`,
    })
  }
  return created
}

/**
 * Срок хранения актов и запросов — 3 года (п. 8 приказа; решение владельца 2026-12-14): акт — с даты уничтожения, запрос
 * с удалением — с даты удаления, остальные закрытые запросы — с даты ответа. Копия акта в S3 уходит в очередь удаления;
 * если акт был подписан — задача «уничтожить подписанный экземпляр» (он у владельца). Возвращает числа.
 */
export async function expireActsAndRequests({ db, withMutation, now, cutoff }) {
  let acts = 0
  for (const a of await db.prepare('SELECT id FROM destruction_acts WHERE act_date < ? ORDER BY id').all(cutoff)) {
    await withMutation(async (tx) => {
      const row = await tx.prepare('SELECT * FROM destruction_acts WHERE id = ? AND act_date < ? FOR UPDATE').get(a.id, cutoff)
      if (!row) return
      const ts = now()
      await tx.prepare('INSERT INTO photo_deletions (storage_key, created_at) VALUES (?, ?)').run(`${ACT_PREFIX}${row.uid}.json`, ts)
      await tx.prepare('DELETE FROM tasks WHERE title = ? AND done = 0').run(signTaskTitle(row))
      if (row.signed_at) {
        await tx.prepare('INSERT INTO tasks (title, due_date, created_at, updated_at, created_by) VALUES (?, ?, ?, ?, NULL)')
          .run(`Уничтожить подписанный экземпляр акта об уничтожении ПДн № ${row.id} от ${ruDate(row.act_date)}: срок хранения 3 года истёк`,
            addWorkdays(mskDate(ts), 5), ts, ts)
      }
      await tx.prepare('DELETE FROM destruction_acts WHERE id = ?').run(row.id)
      acts++
    })
  }
  let requests = 0
  await withMutation(async (tx) => {
    const res = await tx.prepare(`DELETE FROM pd_requests WHERE (erased_at IS NOT NULL AND erased_at < ?)
      OR (erased_at IS NULL AND status IN ('done', 'rejected') AND resolved_at IS NOT NULL AND resolved_at < ?)`).run(cutoff, cutoff)
    requests = res?.changes ?? 0
  })
  return { acts, requests }
}
