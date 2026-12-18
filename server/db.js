import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'
import { createDb, resyncIdentitySequence, withReadSnapshot, withTransaction } from './db-adapter.js'

export { STAGES, TERMINAL_STAGES } from '../src/shared/stages.js'

// node-postgres по умолчанию возвращает BIGINT (oid 20) — то, что отдают COUNT(*)
// и SUM() над INTEGER-колонками, а их в этом коде десятки, весь дашборд и не
// только — JS-строкой, не числом: боится потери точности за пределами
// Number.MAX_SAFE_INTEGER. У малого бизнеса ни счётчик строк, ни сумма сделок в
// рублях никогда не подойдут к этой границе — установим глобальный парсер здесь,
// в ОДНОМ месте, вместо `::int`/`::bigint` на каждом отдельном count/sum по всему
// app.js (счёт на десятки мест, дашборд особенно). НЕ баг pg-mem (используется в
// тестах) — тот возвращает числа нативно, эмулируя JS, а не wire-протокол
// настоящего Postgres; без этой правки тесты были бы зелёными, а прод — молча
// сравнивал бы строки с числами (например, funnel/counts на дашборде во фронте).
pg.types.setTypeParser(20, (v) => parseInt(v, 10))

const SCHEMA_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'schema.sql')

/**
 * Сколько ЛЮБОЙ запрос ждёт блокировки, прежде чем отказаться. Единственное место,
 * где это задаётся: применяется ко всему пулу при подключении.
 *
 * Смысл числа — «дольше самого долгого честного ожидания, но заметно меньше терпения
 * человека». Восстановление дампа сюда не относится: оно снимает потолок у себя.
 */
export const LOCK_WAIT_MS = 10000

/**
 * Проекты — единственные строки со вставленным вручную id (1/2), на которые
 * держится весь остальной код (DEFAULT_PROJECT_ID и вообще любое место, где
 * project_id захардкожен). Раньше это была одна INSERT-строка внутри миграции
 * v3 (server/db.js, SQLite) — теперь отдельный сид-шаг в openDb(), потому что
 * схема (schema.sql) — чистый DDL без данных (план перевода на Postgres,
 * ТЗ nevarium-lab#3: «одна чистая схема», не перенос миграций по шагам).
 */
const SEED_PROJECTS = [
  { id: 1, slug: 'nevarium1', displayName: 'Невариум Лаб ИИ', origins: 'https://nevarium-lab.ru,https://www.nevarium-lab.ru,https://nevarium1.vercel.app' },
  { id: 2, slug: 'nevarium-vizor', displayName: 'Невариум Визор', origins: 'https://nevarium-vizor.ru,https://www.nevarium-vizor.ru' },
  // Третий сайт оператора (задание 2026-11-19, ADR-032). Домены пустые: стенд находится по INTAKE_ALLOWED_ORIGINS=…=nevarium-tectum,
  // боевой домен владелец назовёт отдельно.
  { id: 3, slug: 'nevarium-tectum', displayName: 'Nevarium Tectum', origins: '' },
]

/**
 * Открывает (и при необходимости готовит с нуля) базу — асинхронно, в отличие
 * от прежней синхронной SQLite-версии: pg — сетевой протокол, любое обращение
 * к базе теперь await'ится (план перевода на Postgres, ТЗ nevarium-lab#3).
 *
 * `dbConfig` — ЛИБО строка подключения (`DATABASE_URL`, продакшен: создаётся
 * настоящий `pg.Pool`), ЛИБО уже готовый Pool-совместимый объект (тесты —
 * pg-mem, `db.adapters.createPg()` — используется КАК ЕСТЬ, не оборачивается).
 * Не строка и не null/undefined — значит это пул; так и определяем, что делать.
 */
export async function openDb(dbConfig) {
  // lock_timeout задаётся НА ВЕСЬ ПУЛ, а не точечно перед ожиданием барьера. Точечный
  // `SET LOCAL` защищал только тех, кто до барьера дошёл, — а захват ключа
  // идемпотентности и воркер очереди работают на голом соединении, мимо транзакции, и
  // на восстановлении вставали бы намертво шагом раньше (найдено red team). На уровне
  // пула обойти его нельзя ничем. Само восстановление снимает потолок у себя явно
  // (`SET LOCAL lock_timeout = 0`): оно обязано дождаться, а не отступить.
  const pool =
    dbConfig && typeof dbConfig !== 'string'
      ? dbConfig
      : new pg.Pool({
          connectionString: dbConfig || process.env.DATABASE_URL,
          options: `-c lock_timeout=${LOCK_WAIT_MS}ms`,
        })

  // schema.sql — целиком IF NOT EXISTS, безопасно применять на каждом старте
  // (см. преамбулу schema.sql) — миграционной истории/PRAGMA user_version
  // больше нет, версионировать нечего: схема одна, актуальная.
  const schema = fs.readFileSync(SCHEMA_PATH, 'utf-8')
  await pool.query(schema)

  const db = createDb(pool)
  // Раскрыт для withTransaction(db.pool, fn) в app.js — обёртке нужен «сырой»
  // Pool (с .connect()), которого нет у db-подобного объекта createDb() отдаёт
  // только .prepare()/.query(). Не переиспользуем сам db как транзакционный
  // объект: internally он всегда идёт через пул (новое соединение на вызов),
  // withTransaction обязан держать ОДНО соединение на всю транзакцию.
  db.pool = pool

  // Сид проектов — только если их ещё нет (та же идемпотентность, что и у
  // схемы). resyncIdentitySequence ОБЯЗАТЕЛЕН после явной вставки id (см.
  // schema.sql, преамбула, и db-adapter.js — иначе первый же органический
  // INSERT в projects мог бы столкнуться с id 1 или 2).
  //
  // ВСЯ вставка — ОДНОЙ транзакцией, и это не перестраховка. Условие входа —
  // «проектов ноль»; если процесс упадёт (или оборвётся сеть до Postgres) между
  // вставкой первого и второго проекта, то при следующем старте их будет уже НЕ
  // ноль, сид не выполнится никогда, и «Невариум Визор» пропадёт навсегда — с ним
  // заявки Визора будут молча уезжать в проект по умолчанию. В SQLite-версии
  // сид был одним INSERT-ом с двумя строками внутри транзакции миграции, то есть
  // атомарным даром; при переводе на pg эта атомарность потерялась и её нужно
  // вернуть явно.
  // Не «только в пустой таблице», а «каждый недостающий проект по slug» (ADR-032): на проде таблица уже заполнена,
  // и новый сайт иначе не появился бы вовсе. Существующие строки не трогаем (переименованный, заархивированный
  // проект и правки origins остаются как есть). id — из сида, если свободен, иначе следующий за максимальным
  // (явно, а не через IDENTITY: pg-mem не двигает счётчик после явных id; на Postgres resync ниже подстраховывает).
  await ensureSeedProjects(db, pool)

  // Номер карточки в старых строках очереди уведомлений (ADR-034) — стирается на каждом старте, идемпотентно.
  await scrubOutboxCardNumbers(db)

  // Открытые задачи серии «вернуть клиента» со старыми текстами (задание сайта 2026-12-15) — на новые, идемпотентно.
  await renameWinbackTasks(db)

  // ADR-038 (задание сайта 2026-12-16), все три — идемпотентно, на каждом старте:
  // задача о тарифе — без «продлить»; серии без согласия или при «просил не связываться» — остановить; номера записей NVizor
  // Free — из журнала.
  await renameTariffReminderTasks(db)
  await stopWinbackWithoutConsent(db)
  await scrubNvizorFreeAudit(db)

  return db
}

// Задача-напоминание о тарифе до ADR-038 читалась как предложение продлить (продвижение услуг прямым контактом, ч. 1 ст. 15
// 152-ФЗ — нужно отдельное согласие). Решение владельца 16.12: только напомнить клиенту дату окончания.
const TARIFF_TASK_OLD = /^Продлить тариф «(.*)» \(до ([^)]*)\) — связаться с клиентом$/
export const tariffReminderTitle = (title, until) => `Напомнить клиенту дату окончания тарифа «${title}» (до ${until})`

/** Открытые задачи о тарифе со старым текстом → новый. Закрытые — история, не трогаем. */
export async function renameTariffReminderTasks(db) {
  const rows = await db.prepare("SELECT id, title FROM tasks WHERE done = 0 AND title LIKE 'Продлить тариф%'").all()
  let changed = 0
  for (const r of rows) {
    const m = TARIFF_TASK_OLD.exec(r.title)
    if (!m) continue
    await db.prepare('UPDATE tasks SET title = ? WHERE id = ?').run(tariffReminderTitle(m[1], m[2]), r.id)
    changed++
  }
  return changed
}

/**
 * Серия «вернуть клиента» — только по карточкам с записанным согласием с заявки и без отметки «просил не связываться»
 * (ADR-038; то же правило, что winbackBlock в app.js). Серии, запущенные до правила, останавливаются: открытые задачи
 * удаляются, выполненные остаются историей. Возвращает число остановленных серий (в лог — только число).
 */
export async function stopWinbackWithoutConsent(db) {
  const active = await db.prepare("SELECT id, contact_id FROM winback_sequences WHERE status = 'active'").all()
  let stopped = 0
  for (const s of active) {
    const c = await db.prepare('SELECT no_contact FROM contacts WHERE id = ?').get(s.contact_id)
    const consent = await db.prepare("SELECT 1 AS ok FROM consents WHERE contact_id = ? AND accepted_at IS NOT NULL AND provider = '' LIMIT 1").get(s.contact_id)
    if (c && !Number(c.no_contact) && consent) continue
    await db.prepare('DELETE FROM tasks WHERE winback_sequence_id = ? AND done = 0').run(s.id)
    await db.prepare("UPDATE winback_sequences SET status = 'cancelled', finished_at = ? WHERE id = ?").run(now(), s.id)
    stopped++
  }
  return stopped
}

/**
 * До ADR-038 удаление записи NVizor Free сотрудником писало в журнал номер записи CRM (entity_id) и номер записи приложения
 * («record …»). Журнал хранится без срока, а по этим номерам человека можно найти в копиях NVizor — стираем, оставляя «акт № N».
 */
export async function scrubNvizorFreeAudit(db) {
  const rows = await db.prepare("SELECT id, detail FROM audit_log WHERE entity = 'nvizor_free_reports' AND (entity_id IS NOT NULL OR detail LIKE '%record%')").all()
  for (const r of rows) {
    const rest = String(r.detail || '').replace(/record\s+[^;]*;?\s*/g, '').trim()
    const detail = rest.startsWith('удаление') || rest.startsWith('повторное') ? rest : `удаление записи NVizor Free${rest ? `; ${rest}` : ''}`
    await db.prepare('UPDATE audit_log SET entity_id = NULL, detail = ? WHERE id = ?').run(detail, r.id)
  }
  return rows.length
}

/** Шаг серии с прежним текстом → тот же шаг с новым. Только незакрытые задачи серии: закрытые — история работы. */
export async function renameWinbackTasks(db) {
  let changed = 0
  for (let i = 0; i < WINBACK_OLD_TITLES.length; i++) {
    const res = await db.prepare('UPDATE tasks SET title = ? WHERE title = ? AND done = 0 AND winback_sequence_id IS NOT NULL')
      .run(WINBACK_STEPS[i].title, WINBACK_OLD_TITLES[i])
    changed += res?.changes ?? 0
  }
  return changed
}

/**
 * До 2026-12-13 строка очереди о заявке несла `contactId`, а напоминание о тарифе — ссылку `…/crm/contacts/N` (ADR-034:
 * номер карточки — ПДн, пока у оператора есть связь «номер → человек»). Новые строки номера не несут; здесь чистятся
 * старые, в том числе ещё не отправленные — они уйдут со ссылкой без номера. Чистые строки не трогаются.
 */
export async function scrubOutboxCardNumbers(db) {
  const rows = await db.prepare("SELECT id, payload FROM outbox WHERE payload LIKE '%contactId%' OR payload LIKE '%/crm/contacts/%'").all()
  let changed = 0
  for (const r of rows) {
    let p
    try { p = JSON.parse(r.payload) } catch { continue }
    if (!p || typeof p !== 'object' || Array.isArray(p)) continue
    delete p.contactId
    if (typeof p.text === 'string') p.text = p.text.replace(/\/crm\/contacts\/\d+/g, '/crm/tasks')
    const next = JSON.stringify(p)
    if (next === r.payload) continue
    await db.prepare('UPDATE outbox SET payload = ? WHERE id = ?').run(next, r.id)
    changed++
  }
  return changed
}

/** Добавляет недостающие проекты из SEED_PROJECTS (см. комментарий в openDb). Отдельной функцией — чтобы тест мог вызвать её на «старой» базе. */
export async function ensureSeedProjects(db, pool) {
  const have = await db.prepare('SELECT slug FROM projects').all()
  const haveSlugs = new Set(have.map((r) => r.slug))
  const missing = SEED_PROJECTS.filter((p) => !haveSlugs.has(p.slug))
  if (missing.length === 0) return []
  const ts = now()
  await withTransaction(pool, async (tx) => {
    for (const p of missing) {
      const taken = await tx.prepare('SELECT id FROM projects WHERE id = ?').get(p.id)
      const id = taken ? Number((await tx.prepare('SELECT MAX(id) m FROM projects').get()).m) + 1 : p.id
      await tx
        .prepare('INSERT INTO projects (id, slug, display_name, origins, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(id, p.slug, p.displayName, p.origins, ts)
    }
  })
  await resyncIdentitySequence(pool, 'projects')
  return missing.map((p) => p.slug)
}

export function now() {
  return new Date().toISOString()
}

/**
 * Виды запросов субъекта ПДн — ровно то, что перечислено в п.7 политики на сайтах.
 * Ключи хранятся в pd_requests.kind, подписи показываются в интерфейсе.
 */
export const PD_REQUEST_KINDS = {
  access: 'узнать, какие данные есть',
  correct: 'исправить неточные данные',
  delete: 'отозвать согласие и удалить данные',
  stop: 'прекратить обработку',
}

/** Срок исполнения по 152-ФЗ и по обещанию в политике — 10 рабочих дней. */
export const PD_DEADLINE_WORKDAYS = 10

/**
 * Дедлайн = N рабочих дней от даты (только пн–пт).
 * Государственные праздники сознательно не учитываем: их даты каждый год переносятся
 * постановлением, и держать этот календарь в коде — источник тихих ошибок. Без них
 * дедлайн получается раньше законного, то есть в запас, а не в просрочку.
 */
export function addWorkdays(fromIsoDate, days = PD_DEADLINE_WORKDAYS) {
  const d = new Date(`${fromIsoDate}T00:00:00Z`)
  let left = days
  while (left > 0) {
    d.setUTCDate(d.getUTCDate() + 1)
    const weekday = d.getUTCDay()
    if (weekday !== 0 && weekday !== 6) left--
  }
  return d.toISOString().slice(0, 10)
}

/**
 * Расписание серии «вернуть клиента»: через сколько дней после отказа ставим задачу.
 * Два месяца, три касания — чаще превращается в рутину, которую перестают замечать.
 * Только УТОЧНЕНИЕ, актуальна ли задача клиента, — не предложение услуг (задание сайта 2026-12-15, решение владельца:
 * ч. 1 ст. 15 152-ФЗ — продвижение без предварительного согласия; политика ПДн описывает серию именно так). Меняя текст,
 * не возвращай «предложить вернуться» — это уже реклама, на неё согласия нет.
 */
export const WINBACK_STEPS = [
  { days: 7, title: 'Уточнить у клиента, актуальна ли задача' },
  { days: 30, title: 'Позвонить: уточнить, актуальна ли задача' },
  { days: 60, title: 'Последний раз уточнить, актуальна ли задача' },
]
/** Прежние тексты шагов (до 2026-12-15) — открытые задачи с ними переименовываются при старте (renameWinbackTasks). */
export const WINBACK_OLD_TITLES = [
  'Написать клиенту: уточнить причину отказа',
  'Позвонить клиенту: узнать, не изменилась ли ситуация',
  'Финальное касание: предложить вернуться к задаче',
]

/** Проект по умолчанию для строк без явной привязки (совпадает с id в SEED_PROJECTS). */
export const DEFAULT_PROJECT_ID = 1

/**
 * Таблицы, попадающие в JSON-дамп. Порядок важен: при импорте вставляем в этом
 * порядке (родители раньше детей), удаляем в обратном.
 *
 * Почему сюда входят pd_requests и audit_log: на App Platform нет shell-доступа,
 * поэтому положить обратно файл базы там нечем (и теперь тем более — база вообще
 * не файл, а управляемый Postgres) — единственный реальный путь восстановления
 * это «Импорт JSON» через браузер. Всё, чего нет в дампе, при потере доступа к
 * базе исчезает навсегда, включая записи об исполнении запросов ПДн и журнал —
 * то есть ровно то, чем это исполнение доказывают (ADR-013).
 *
 * consents стоит СРАЗУ после deals (не в конце): вставка идёт в этом порядке, а
 * consents.deal_id ссылается на уже вставленную строку deals.
 */
export const DUMP_TABLES = ['contacts', 'deals', 'consents', 'tasks', 'interactions', 'pd_requests', 'audit_log', 'nvizor_free_reports',
  // Тарифы клиентов (v6, ADR-019): порядок важен — родители раньше детей (FK).
  'entitlements', 'entitlement_checks', 'client_links',
  // Привязки входа клиента через Яндекс ID (v12, ADR-029): после client_links, до настроек; ссылаются на contacts.
  'client_identities',
  // Сводка сделок удалённых клиентов (v15, ADR-035): ссылается только на projects.
  'deal_totals',
  // Настройки CRM (v7, ADR-020).
  'settings']

/**
 * ДЕМО-СТРОКИ ТЕПЕРЬ ВХОДЯТ В ДАМП. Раньше они отсеивались (`WHERE demo = 0`), и в
 * SQLite это было безобидно — внешних ключей там не было вовсе. После перехода на
 * Postgres `deals.contact_id`/`interactions.contact_id` — настоящие `NOT NULL
 * REFERENCES contacts(id)`, а завести НЕ демо-сделку на демо-контакте можно обычным
 * интерфейсом: демо-контакты видны в общем списке, а обработчик создания колонку
 * `demo` не проставляет. Такой ребёнок уезжал в дамп без родителя, и импорт этого же
 * файла падал на внешнем ключе — ночной бэкап оказывался невосстановим, и выяснялось
 * это только в аварии (найдено независимым ревью, воспроизведено).
 *
 * Из двух починок выбрана эта, а не «отсеивать и детей демо-родителей»: та молча
 * теряла бы НАСТОЯЩУЮ сделку из бэкапа. Демо-строки в дампе безвредны — они помечены
 * `demo = 1`, импорт колонку принимает, а кнопка «Удалить демо-данные» работает и
 * после восстановления.
 */
const DEMO_FILTERED = new Set()

/**
 * Версия формата дампа. v1 — без pd_requests и audit_log (дампы до 2026-07-30).
 * v3 — pd_requests обзавёлся verified_at. v4 — новая таблица consents. v5 — новая
 * таблица nvizor_free_reports (тариф Free приложения NVizor). v6 — тарифы клиентов
 * (entitlements, entitlement_checks, client_links; ADR-019). Импорт обязан
 * принимать все — старый бэкап должен восстанавливаться (см. app.js,
 * hasCompliance/hasConsents/hasFreeReports).
 */
// v8 (2026-10-17): у deals колонки plan/invoice_channel/invoice_contact (заявка сайта Визора).
// v11 (2026-10-23): у deals колонки источника channel/utm_source/utm_medium/utm_campaign/ref_host/landing (ADR-027).
// v12 (2026-11-01): таблица client_identities и колонки client_links.kind/expires_at (вход клиента через Яндекс ID, ADR-029).
// v13 (2026-12-11): у consents колонки provider/unlinked_at (согласие на привязку Яндекс ID / VK ID).
// v14 (2026-12-13): у audit_log колонка contact_id (номер карточки в журнале стирается с её удалением, ADR-034).
// v15 (2026-12-13): таблица deal_totals (сводка сделок удалённых клиентов) и колонка pd_requests.erased_at (ADR-035).
// v16 (2026-12-14): interactions.winback, pd_requests.outcome; у deal_totals больше нет amount (ADR-036). Импорт v15 сумму
// сводки отбрасывает. Акты об уничтожении (destruction_acts) в дамп НЕ входят — импорт их не трогает (повтор удалений).
// v17 (2026-12-18): contacts.no_contact («просил не связываться»), pd_requests.free_phone (запрос по записям NVizor Free, ADR-038).
export const DUMP_VERSION = 17

/**
 * Дамп — ОДИН согласованный снимок базы, не серия независимых чтений
 * (withReadSnapshot, db-adapter.js). Это не перестраховка: заявки приходят с
 * сайтов круглосуточно и сами, а ночной бэкап читает семь таблиц подряд. Через
 * пул каждая из них читалась бы своим соединением и своим снимком — заявка,
 * закоммитившаяся между `contacts` и `deals`, положила бы в файл сделку без её
 * контакта. `deals.contact_id` — NOT NULL REFERENCES contacts(id), поэтому
 * импорт такого файла падает на внешнем ключе. Отказ был бы тихим вдвойне:
 * бэкап создаётся, уходит в MAX, выглядит рабочим — и оказывается негодным
 * ровно в момент аварии, когда он единственный путь восстановления (ADR-013).
 */
export async function buildDump(db) {
  const data = { version: DUMP_VERSION, exportedAt: now() }
  await withReadSnapshot(db.pool, async (snap) => {
    for (const t of DUMP_TABLES) {
      data[t] = await snap.prepare(`SELECT * FROM ${t}${DEMO_FILTERED.has(t) ? ' WHERE demo = 0' : ''}`).all()
    }
    // Пользователи — только для справки «кто был в команде»: импорт их не восстанавливает,
    // иначе чужие хеши паролей могли бы заменить текущего администратора и запереть вход.
    // Читается тем же снимком — «команда» должна соответствовать остальному файлу.
    data.team = await snap.prepare('SELECT id, name, email, role FROM users').all()
  })
  return data
}
