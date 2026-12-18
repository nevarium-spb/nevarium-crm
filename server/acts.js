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
//
// Задание сайта 2026-12-15 (ADR-037): акт — при ЛЮБОМ уничтожении по ст. 21 152-ФЗ, не только карточки: снятие привязки
// Яндекс ID / VK ID (отвязка клиентом, отзыв ссылок сотрудником, конец доступа, слияние дублей) и удаление записи NVizor Free
// (сотрудником и по сроку). Единица акта (cards[]) — карточка, привязка или запись NVizor (поле kind); записывает её
// recordDestruction. «Уничтожение выполнил» — ФИО и должность (п. 3 «г»): сотрудник — из его профиля, автоматическое
// удаление — ответственный из настроек; лицо, обрабатывающее данные по поручению (п. 3 «б»), — из настроек. При подписи
// весь текст акта (причина, способ, лица) сохраняется снимком: правка кода не меняет подписанный акт.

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
  // Обезличивание до ADR-035 было только ручным (запрос ПДн или кнопка в карточке, в журнале — «исполнение запроса субъекта
  // ПДн»); автоматического обезличивания по сроку не было никогда (проверено по коду a633695^, задание сайта 2026-12-15).
  legacy: 'исполнение ранее полученных требований субъектов персональных данных: удаление карточек, обезличенных вручную до перехода '
    + 'на удаление (автоматического обезличивания по сроку в CRM не было)',
  restore: 'повторное уничтожение после восстановления базы данных из резервной копии или выгрузки',
  binding_unlink: 'отзыв субъектом персональных данных согласия на привязку входа через Яндекс ID / VK ID (отвязка в личном кабинете)',
  // Тексты binding_relink и binding_expired — дословно юриста сайта (задание 2026-12-16, ADR-038). Подписанные акты хранят
  // снимок прежнего текста (signAct) и не меняются.
  binding_relink: 'прекращение действия согласия на прежнюю привязку (согласие действовало, пока аккаунт привязан): клиент привязал '
    + 'в личном кабинете другой аккаунт того же сервиса (Яндекс ID / VK ID), прежний идентификатор аккаунта не нужен для целей обработки',
  binding_revoke: 'прекращение доступа клиента в личный кабинет (сотрудник отозвал все ссылки — по обращению клиента или по решению '
    + 'оператора): привязка входа через Яндекс ID / VK ID больше не нужна для целей обработки',
  binding_expired: 'достижение цели обработки (утрата необходимости в ней): у клиента не осталось ни действующего тарифа, ни действующей ссылки в личный кабинет — '
    + 'привязка входа через Яндекс ID / VK ID удалена автоматически',
  binding_merge: 'объединение повторяющихся карточек одного клиента: лишняя привязка входа того же сервиса (Яндекс ID / VK ID) не нужна '
    + 'для целей обработки',
  free_staff: 'персональные данные не нужны для целей обработки (запись о бесплатной проверке NVizor Free удалена сотрудником: ошибочная '
    + 'или тестовая запись)',
  free_retention: 'истечение срока хранения записи о бесплатной проверке NVizor Free: 3 года после выдачи отчёта',
  // Удаление сделки сотрудником (решение владельца 2026-12-16, ADR-038): вместе со сделкой уходят текст первой заявки, тариф,
  // контакт для счёта, сумма, источник и фото заявки (с координатами) — тоже уничтожение ПДн, суточный акт.
  deal_staff: 'персональные данные не нужны для целей обработки (сделка удалена сотрудником: ошибочная, тестовая или повторная заявка)',
}

/** Срок хранения записи NVizor Free без карточки клиента — лет после выдачи отчёта (задание сайта 2026-12-15). */
export const FREE_KEEP_YEARS = 3

export const ACT_SIGN_METHODS = { ep: 'усиленной электронной подписью', paper: 'на бумаге (собственноручно)' }

export const SYSTEM_CRM = 'Невариум CRM — база данных PostgreSQL (Timeweb Cloud, Россия)'
export const SYSTEM_S3 = 'Хранилище файлов Невариум CRM — объектное хранилище S3 (Timeweb Cloud, Россия)'

/** Срок хранения резервных копий хостинга, дней (раздел 6 политики ПДн: «до 30 дней»). */
export const BACKUP_KEEP_DAYS = 30

/**
 * Способ уничтожения (п. 3 «ж»): с датой, не позже которой истекут резервные копии хостинга (задание сайта 2026-12-15: по
 * одному прочтению п. 8 ст. 3 152-ФЗ уничтожение завершено, только когда истекла последняя копия). actDate — дата акта (МСК):
 * все удаления акта — в этот день.
 */
export function destructionMethod(actDate, systems = []) {
  const files = systems.includes(SYSTEM_S3)
  return 'Программное удаление записей из базы данных CRM средствами СУБД (SQL DELETE) без возможности восстановления средствами CRM'
    + (files ? '; файлы — удаление объектов из хранилища S3 (очередь удаления CRM, в течение нескольких минут)' : '')
    + `. Резервные копии хостинга хранятся до ${BACKUP_KEEP_DAYS} дней: копии с этими данными истекут не позже `
    + `${ruDate(addDays(actDate, BACKUP_KEEP_DAYS))}; при восстановлении базы из копии CRM по актам удаляет эти данные повторно.`
}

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
  // Запись NVizor Free без карточки (задание сайта 2026-12-15): имя и телефон — общими категориями выше, остальное — здесь.
  free_record: 'сведения о бесплатной проверке NVizor Free (обозначение объекта, координаты мест съёмки, сведения об устройствах, '
    + 'отпечатки фотографий, дата выдачи отчёта)',
}

/** Категории записи NVizor Free: что в ней есть. */
export function freeRecordCategories(row) {
  const has = []
  if (String(row?.client_name || '').trim()) has.push('name')
  if (String(row?.phone_key || '').trim()) has.push('phone')
  has.push('free_record')
  return has.map((k) => ACT_CATEGORIES[k])
}

/**
 * Дата выдачи отчёта NVizor Free для срока и акта ('YYYY-MM-DD', МСК): меньшая из «выдан» (присылает приложение) и времени
 * записи в CRM — дата из будущего (часы ПК) срок не продлевает, неразборчивая — заменяется временем записи.
 */
export function freeRecordDate(row) {
  const created = mskDate(row?.created_at)
  const used = Date.parse(row?.used_at)
  if (!Number.isFinite(used)) return created
  const u = mskDate(new Date(used).toISOString())
  return u < created ? u : created
}

/** Название сервиса входа для акта. */
export const PROVIDER_TITLES = { yandex: 'Яндекс ID', vk: 'VK ID' }

const parseList = (s) => { try { const v = JSON.parse(s || '[]'); return Array.isArray(v) ? v : [] } catch { return [] } }
const ruDate = (iso) => { const d = String(iso || '').slice(0, 10); return d.length === 10 ? `${d.slice(8, 10)}.${d.slice(5, 7)}.${d.slice(0, 4)}` : d }
const addDays = (ymd, n) => {
  const ms = Date.parse(`${String(ymd).slice(0, 10)}T00:00:00Z`)
  return Number.isFinite(ms) ? new Date(ms + n * 86400e3).toISOString().slice(0, 10) : String(ymd || '')
}
/** Дата и время по МСК для таблицы акта: «дд.мм.гггг чч:мм». */
const ruDateTime = (iso) => {
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return ''
  const s = new Date(ms + 3 * 3600e3).toISOString()
  return `${ruDate(s)} ${s.slice(11, 16)}`
}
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
    categories, systems, log, destroyed_by, performers, note, source_key, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`)
    .run(a.uid || newUid(), a.act_date, a.reason, a.pd_request_id ?? null, a.pd_request_created_at ?? null, a.subject || '',
      JSON.stringify(a.cards || []), JSON.stringify(a.categories || []), JSON.stringify(a.systems || []), JSON.stringify(a.log || []),
      a.destroyed_by || '', JSON.stringify(a.performers || []), a.note || '', a.source_key ?? null, ts, ts)
  const act = { ...a, id: info.lastInsertRowid }
  await createSignTask(tx, act, ts)
  return act.id
}

/**
 * Кто уничтожил (п. 3 «г»): сотрудник — { uid, email, name } (ФИО и должность — из профиля, снимок на момент удаления — на случай,
 * если сотрудника потом удалят); система (ночная уборка, отвязка самим клиентом, повтор после восстановления) — { system: true }:
 * в акте за неё отвечает лицо из настроек «ответственный за автоматическое удаление».
 */
export const performerOf = (req) => (req?.user?.id ? { uid: req.user.id, email: req.user.email || '', name: req.user.name || '' } : { system: true })
const performerKey = (p) => (p?.system ? 'system' : p?.uid != null ? `u:${p.uid}` : `e:${String(p?.email || '').toLowerCase()}`)

/** Запись журнала для акта (п. 5): кто — почта сотрудника или «system», uid — для ФИО и должности в акте. */
export const actLogEntry = (req, action, detail, at) => ({ at, by: req?.user?.email || 'system', ...(req?.user?.id ? { uid: req.user.id } : {}), action, detail })

/**
 * Записать уничтожение в акт (та же транзакция, что удаление). item — единица акта: карточка { id, created_at, … },
 * привязка { kind: 'binding', … } или запись NVizor { kind: 'free', … }; erased_at и categories — у каждой. По запросу
 * субъекта — новый акт; иначе — дописать в неподписанный акт этого дня с той же причиной (SELECT … FOR UPDATE: два удаления
 * подряд не теряют строки друг друга) или завести новый. Возвращает номер акта. Запись журнала добавляет appendActLog —
 * после audit(), где уже есть номер акта.
 */
export async function recordDestruction(tx, { reason, actDate, item, categories, systems = [SYSTEM_CRM], pdRequest = null, intoAct = null, performer = { system: true }, destroyedBy = '', ts }) {
  if (!ACT_REASONS[reason]) throw new Error(`unknown act reason: ${reason}`)
  const perf = { ...performer }
  if (perf.uid != null) {
    const u = await tx.prepare('SELECT full_name, position FROM users WHERE id = ?').get(perf.uid)
    if (u?.full_name) perf.full_name = u.full_name
    if (u?.position) perf.position = u.position
  }
  // intoAct — дописать в акт, заведённый в этой же транзакции (запрос по записям NVizor Free: все записи телефона — один акт).
  const into = intoAct ? await tx.prepare('SELECT * FROM destruction_acts WHERE id = ? AND signed_at IS NULL FOR UPDATE').get(intoAct) : null
  if (pdRequest && !into) {
    return insertAct(tx, {
      act_date: actDate, reason, pd_request_id: pdRequest.id, pd_request_created_at: pdRequest.created_at,
      subject: pdRequest.requester || '', cards: [item], categories, systems, destroyed_by: destroyedBy, performers: [perf],
    }, ts)
  }
  const open = into || (await tx.prepare(`SELECT * FROM destruction_acts WHERE act_date = ? AND reason = ? AND pd_request_id IS NULL
    AND signed_at IS NULL AND source_key IS NULL ORDER BY id FOR UPDATE`).all(actDate, reason)).pop()
  if (!open) {
    return insertAct(tx, { act_date: actDate, reason, cards: [item], categories, systems, destroyed_by: destroyedBy, performers: [perf] }, ts)
  }
  const by = union(String(open.destroyed_by || '').split('; ').filter(Boolean), [destroyedBy].filter(Boolean))
  const performers = parseList(open.performers)
  const at = performers.findIndex((p) => performerKey(p) === performerKey(perf))
  if (at < 0) performers.push(perf)
  else performers[at] = { ...performers[at], ...perf }
  await tx.prepare(`UPDATE destruction_acts SET cards = ?, categories = ?, systems = ?, destroyed_by = ?, performers = ?, updated_at = ?, backed_up_at = NULL WHERE id = ?`)
    .run(JSON.stringify([...parseList(open.cards), item]), JSON.stringify(union(parseList(open.categories), categories, CATEGORY_ORDER)),
      JSON.stringify(union(parseList(open.systems), systems, SYSTEM_ORDER)), by.join('; '), JSON.stringify(performers), ts, open.id)
  return open.id
}

/** Удаление карточки (eraseContact в app.js) — частный случай recordDestruction. */
export async function recordErasure(tx, { reason, actDate, card, facts, pdRequest = null, destroyedBy, performer, ts }) {
  return recordDestruction(tx, {
    reason, actDate, pdRequest, destroyedBy, performer, ts, categories: facts.categories, systems: facts.systems,
    item: { ...card, erased_at: card.erased_at || ts, categories: facts.categories },
  })
}

/**
 * Удаление привязок входа (Яндекс ID / VK ID) карточки contactId с актом — общий путь для отвязки клиентом, отзыва ссылок,
 * конца доступа и слияния. provider — только этот сервис (иначе все); ids — только эти строки. Возвращает число удалённых
 * привязок и номер акта (null, если удалять было нечего). Журнал пишет вызывающий: ему нужен номер акта.
 */
export async function destroyBindings(tx, { contactId, provider = null, ids = null, reason, req = null, ts, actDate }) {
  const where = ['contact_id = ?']
  const args = [contactId]
  if (provider) { where.push('provider = ?'); args.push(provider) }
  let rows = await tx.prepare(`SELECT id, provider, created_at FROM client_identities WHERE ${where.join(' AND ')} ORDER BY id FOR UPDATE`).all(...args)
  if (ids) rows = rows.filter((r) => ids.includes(Number(r.id)))
  if (!rows.length) return { removed: 0, actId: null }
  const contact = await tx.prepare('SELECT created_at FROM contacts WHERE id = ?').get(contactId)
  let actId = null
  for (const r of rows) {
    await tx.prepare('DELETE FROM client_identities WHERE id = ?').run(r.id)
    actId = await recordDestruction(tx, {
      reason, actDate, ts, performer: performerOf(req), categories: [ACT_CATEGORIES.identities],
      item: {
        kind: 'binding', contact_id: Number(contactId), contact_created_at: contact?.created_at || null, provider: r.provider,
        identity_id: Number(r.id), identity_created_at: r.created_at, erased_at: ts, categories: [ACT_CATEGORIES.identities],
      },
    })
  }
  return { removed: rows.length, actId }
}

/**
 * Удаление записи NVizor Free с актом (сотрудником или по сроку). row — строка nvizor_free_reports целиком, прочитанная под
 * блокировкой. В акте — номер записи CRM и дата выдачи отчёта, без имени и телефона. Возвращает номер акта.
 */
export async function destroyFreeRecord(tx, { row, reason, req = null, ts, actDate, pdRequest = null, intoAct = null }) {
  await tx.prepare('DELETE FROM nvizor_free_reports WHERE id = ?').run(row.id)
  const categories = freeRecordCategories(row)
  return recordDestruction(tx, {
    reason, actDate, ts, performer: performerOf(req), categories, pdRequest, intoAct,
    item: { kind: 'free', id: Number(row.id), created_at: row.created_at, used_at: freeRecordDate(row), erased_at: ts, categories },
  })
}

/** Категории сделки (ADR-038): сведения о заявке и сделке, фото заявки — если были. */
export function dealCategories({ photos = 0 } = {}) {
  return [ACT_CATEGORIES.deals, ...(photos ? [ACT_CATEGORIES.lead_photos] : [])]
}

/** Выгрузка из журнала (п. 5): запись журнала об удалении — в акт. */
export async function appendActLog(tx, actId, entry, ts) {
  const row = await tx.prepare('SELECT log FROM destruction_acts WHERE id = ? FOR UPDATE').get(actId)
  if (!row) return
  await tx.prepare('UPDATE destruction_acts SET log = ?, updated_at = ?, backed_up_at = NULL WHERE id = ?')
    .run(JSON.stringify([...parseList(row.log), entry]), ts, actId)
}

/** Пользователи CRM для акта: id → { name, email, full_name, position }. runner — db или tx. */
export async function loadActUsers(runner) {
  return (await runner.prepare('SELECT id, name, email, full_name, position FROM users').all()).map((u) => ({ ...u, id: Number(u.id) }))
}

/** Реквизиты из настроек (п. 3 «а», «б» и подписант). */
const settingsSigner = (settings) => ({
  operator: settings['act.operator'] || '', address: settings['act.address'] || '', processor: settings['act.processor'] || '',
  name: settings['act.signer_name'] || '', position: settings['act.signer_position'] || '',
})

/**
 * Кто уничтожил — ФИО и должность (п. 3 «г»). Сотрудник — из профиля (users.full_name/position), если профиль пуст или
 * сотрудника уже нет — снимок на момент удаления; система — ответственный за автоматическое удаление из настроек, а если он
 * не указан — подписант. Акты до ADR-037 списка не несут: лица — по записям журнала в акте (почта/«system»), иначе по
 * «удалил» прежнего формата. missing — ФИО или должность не заполнены: такой акт подписать нельзя.
 */
export function resolvePerformers(row, settings = {}, users = []) {
  let list = parseList(row.performers)
  if (!list.length) {
    const seen = new Map()
    for (const e of parseList(row.log)) {
      const p = e?.uid != null ? { uid: Number(e.uid), email: e.by || '' } : e?.by === 'system' ? { system: true } : e?.by ? { email: e.by } : null
      if (p && !seen.has(performerKey(p))) seen.set(performerKey(p), p)
    }
    const by = String(row.destroyed_by || '')
    if (!seen.size && /автоматически/.test(by)) seen.set('system', { system: true })
    if (!seen.size) for (const m of by.matchAll(/([^\s();]+@[^\s();]+)/g)) seen.set(`e:${m[1].toLowerCase()}`, { email: m[1] })
    list = [...seen.values()]
  }
  const byId = new Map(users.map((u) => [Number(u.id), u]))
  const byEmail = new Map(users.map((u) => [String(u.email || '').toLowerCase(), u]))
  const out = []
  const keys = new Set()
  for (const p of list) {
    if (p.system) {
      if (keys.has('system')) continue
      keys.add('system')
      const fullName = settings['act.auto_name'] || settings['act.signer_name'] || ''
      const position = settings['act.auto_position'] || (settings['act.auto_name'] ? '' : settings['act.signer_position']) || ''
      out.push({ kind: 'system', fullName, position, role: 'ответственный за автоматическое удаление (удаление выполнено программой CRM по правилу)', missing: !fullName || !position })
      continue
    }
    const u = (p.uid != null && byId.get(Number(p.uid))) || byEmail.get(String(p.email || '').toLowerCase()) || null
    const key = u ? `u:${u.id}` : performerKey(p)
    if (keys.has(key)) continue
    keys.add(key)
    const fullName = u?.full_name || p.full_name || ''
    const position = u?.position || p.position || ''
    out.push({ kind: 'user', fullName, position, role: 'сотрудник, выполнивший удаление', staff: u?.name || p.name || p.email || '', missing: !fullName || !position })
  }
  // Акт задним числом без записи журнала: кто удалял, не сохранилось — за удаление отвечает подписант от оператора.
  if (!out.length) {
    const fullName = settings['act.signer_name'] || ''
    const position = settings['act.signer_position'] || ''
    out.push({ kind: 'unknown', fullName, position, role: 'ответственный за обработку персональных данных (кто выполнил удаление до введения актов, не сохранилось)', missing: !fullName || !position })
  }
  return out
}

/** Подписи: все, кто уничтожил, и подписант от оператора; одно лицо (то же ФИО) — одна подпись. */
function signaturesOf(performers, signer) {
  const norm = (s) => String(s || '').trim().toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ')
  const out = []
  for (const p of performers) {
    if (out.some((s) => s.fullName && norm(s.fullName) === norm(p.fullName))) continue
    out.push({ fullName: p.fullName, position: p.position, role: 'Уничтожение выполнил' })
  }
  const same = out.find((s) => s.fullName && norm(s.fullName) === norm(signer.name))
  if (same) same.role = 'Уничтожение выполнил; подписывает от оператора'
  else out.push({ fullName: signer.name, position: signer.position, role: 'От оператора' })
  return out
}

/** Строки таблицы акта: что уничтожено, когда, какие категории. Акты до ADR-037 времени и категорий по строке не несут. */
export function actItems(cards) {
  return cards.map((c) => {
    let label
    if (c?.kind === 'binding') label = `привязка ${PROVIDER_TITLES[c.provider] || c.provider} к карточке № ${c.contact_id}${c.contact_created_at ? ` от ${ruDate(c.contact_created_at)}` : ''}`
    else if (c?.kind === 'free') label = `запись NVizor Free № ${c.id}, отчёт выдан ${ruDate(c.used_at)}`
    else if (c?.kind === 'deal') label = `сделка № ${c.id}${c.created_at ? ` от ${ruDate(c.created_at)}` : ''}${c.contact_id ? ` (карточка № ${c.contact_id})` : ''}`
    else label = `карточка № ${c?.id}${c?.created_at ? ` от ${ruDate(c.created_at)}` : ''}`
    return { label, erasedAt: c?.erased_at ? ruDateTime(c.erased_at) : '', categories: Array.isArray(c?.categories) ? c.categories : [] }
  })
}

/**
 * Акт в виде для API и печати. settings — реквизиты, users — пользователи CRM (loadActUsers). У подписанного — снимок на момент
 * подписи: реквизиты, лица, причина и способ (подписанный акт не меняется с правкой кода или настроек).
 */
export function actView(row, settings = {}, users = []) {
  let snap = null
  try { snap = row.signer ? JSON.parse(row.signer) : null } catch { snap = null }
  const signer = snap ? { processor: '', ...snap } : settingsSigner(settings)
  const systems = parseList(row.systems)
  const performers = snap?.performers || resolvePerformers(row, settings, users)
  const cards = parseList(row.cards)
  return {
    id: row.id,
    uid: row.uid,
    actDate: row.act_date,
    reason: row.reason,
    reasonText: snap?.reasonText || ACT_REASONS[row.reason] || row.reason,
    pdRequestId: row.pd_request_id,
    subject: row.subject,
    cards,
    items: actItems(cards),
    categories: parseList(row.categories),
    systems,
    method: snap?.method || destructionMethod(row.act_date, systems),
    backupsExpire: addDays(row.act_date, BACKUP_KEEP_DAYS),
    log: parseList(row.log),
    destroyedBy: row.destroyed_by,
    performers,
    signatures: snap?.signatures || signaturesOf(performers, signer),
    note: row.note,
    signedAt: row.signed_at,
    signedMethod: row.signed_method,
    signedMethodText: ACT_SIGN_METHODS[row.signed_method] || '',
    signer,
    ready: Boolean(snap) || readiness(signer, performers) === null,
    missing: snap ? null : readiness(signer, performers),
    backedUp: Boolean(row.backed_up_at),
    keepUntil: `${Number(String(row.act_date).slice(0, 4)) + ACT_KEEP_YEARS}${String(row.act_date).slice(4, 10)}`,
    createdAt: row.created_at,
  }
}

/** Чего не хватает для подписи: 'signer_required' (реквизиты) или 'performer_required' (ФИО/должность лица), иначе null. */
function readiness(signer, performers) {
  if (!signer.operator || !signer.address || !signer.processor || !signer.name || !signer.position) return 'signer_required'
  if (performers.some((p) => p.missing)) return 'performer_required'
  return null
}

/** Отметить акт подписанным: снимок всего текста акта, задача «Подписать» закрывается. Ошибка — строкой-кодом. */
export async function signAct(tx, id, method, user, settings, ts) {
  if (!ACT_SIGN_METHODS[method]) return { error: 'bad_method' }
  const signer = settingsSigner(settings)
  const row = await tx.prepare('SELECT * FROM destruction_acts WHERE id = ? FOR UPDATE').get(id)
  if (!row) return { error: 'not_found' }
  if (row.signed_at) return { error: 'already_signed' }
  const performers = resolvePerformers(row, settings, await loadActUsers(tx))
  const missing = readiness(signer, performers)
  if (missing) return { error: missing }
  const systems = parseList(row.systems)
  const snap = {
    ...signer, performers, signatures: signaturesOf(performers, signer),
    reasonText: ACT_REASONS[row.reason] || row.reason, method: destructionMethod(row.act_date, systems),
  }
  await tx.prepare(`UPDATE destruction_acts SET signed_at = ?, signed_method = ?, signed_by = ?, signer = ?, updated_at = ?, backed_up_at = NULL WHERE id = ?`)
    .run(ts, method, user.id ?? null, JSON.stringify(snap), ts, id)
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
        'destroyed_by', 'performers', 'note', 'source_key', 'signed_at', 'signed_method', 'signed_by', 'signer', 'created_at', 'updated_at']
      const vals = cols.map((c) => (a[c] === undefined ? null : a[c]))
      const defaults = { subject: '', cards: '[]', categories: '[]', systems: '[]', log: '[]', destroyed_by: '', performers: '[]', note: '', signed_method: '', signer: '' }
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
