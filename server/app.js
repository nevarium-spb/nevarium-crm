import fs from 'node:fs'
import Fastify from 'fastify'
import cookie from '@fastify/cookie'
import staticPlugin from '@fastify/static'
import { normalizeConsent } from './consent.js'
import { DEFAULT_PROJECT_ID, DUMP_TABLES, DUMP_VERSION, PD_REQUEST_KINDS, WINBACK_STEPS, addWorkdays, buildDump, openDb, now, STAGES, TERMINAL_STAGES } from './db.js'
import { withTransaction, resyncIdentitySequence, lockTablesForRestore, maintenanceBarrier, tryClaimIdempotencyKey } from './db-adapter.js'
import { hashPassword, verifyPassword, fakeVerifyDelay, verifyOrFake, signToken, verifyToken, reserveVerify, loginSucceeded, sleep, admitLoginRequest, releaseLoginRequest, SESSION_TTL_DAYS, MIN_PASSWORD_LENGTH, MIN_ADMIN_PASSWORD_LENGTH } from './auth.js'
import { enqueue } from './telegram.js'
import { registerNvizorRoutes, registerNvizorAdminRoutes, deleteNvizorFreeReportsForPhone, nvizorPhoneKey } from './nvizor.js'
import { registerEntitlementRoutes, deleteEntitlementsForContact, closeBindingConsents } from './entitlements.js'
import { loadSettings } from './settings.js'
import { collectErasureFacts, recordErasure, appendActLog, actView, signAct, backupActs, restoreActsFromStorage, backfillActs,
  expireActsAndRequests, ensureSignTasks, ACT_SIGN_METHODS, performerOf, actLogEntry, destroyBindings, destroyFreeRecord, loadActUsers,
  FREE_KEEP_YEARS, PROVIDER_TITLES, freeRecordDate, recordDestruction, dealCategories, SYSTEM_CRM, SYSTEM_S3 } from './acts.js'
import { registerYandexAuth, registerVkAuth } from './client-auth.js'
import { createMailer } from './mailer.js'
import { registerAccountRoutes, recordLogin } from './account.js'
import { createS3, registerPhotoRoutes, queuePhotoDeletion } from './photos.js'
import { createUploads } from './uploads.js'
import { createIntake, INTAKE_ROUTES } from './intake.js'
import { registerAnalyticsRoutes } from './analytics.js'
import { CHANNEL_CODES, channelTitle, normalizeAttribution } from '../src/shared/attribution.js'
import { runClientMailQueue } from './client-mail.js'
import { scrubContactAudit, moveContactAudit } from './audit.js'
import { LEAD_PLANS, INVOICE_CHANNELS, INVOICE_CONTACT_MAX, normalizeLeadPlan, normalizeInvoice, normalizeLeadEmail, invoiceMessengerValue, invoiceLabel, leadPlanTitle } from '../src/shared/lead-fields.js'

const COOKIE = 'nv_session'
const MSK = 'Europe/Moscow'
const LIST_SCAN_LIMIT = 2000
const LIST_PAGE_SIZE = 500
const LEAD_WINDOW_MS = 60_000
const LEAD_MAX_PER_WINDOW = 3

export function mskToday(offsetDays = 0, nowMs = Date.now()) {
  const d = new Date(nowMs + offsetDays * 864e5)
  return new Intl.DateTimeFormat('sv-SE', { timeZone: MSK }).format(d) // YYYY-MM-DD
}

const trim = (v, max = 500) => String(v ?? '').trim().slice(0, max)
// Колонки источника у сделки (ADR-027) — в том же порядке, что attrArgs в POST /api/leads.
const ATTR_COLS = 'channel, utm_source, utm_medium, utm_campaign, ref_host, landing'
// Тот же экранировщик, что в telegram.js (leadMessage) — уведомления
// идут с format: 'html', и непроверенный текст в них ломает разметку. Нужен здесь
// отдельно: kind в /api/pd-requests теперь сохраняется как прислано (см. ниже), и
// именно НЕРАСПОЗНАННЫЙ (то есть непроверенный, публикой присланный) kind попадает
// в текст уведомления, если его не экранировать.
const escHtml = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

// Доверенных прокси-хопов по умолчанию — один (App Platform). Тесты и dev создают
// приложение без прокси: с trustProxy=1 и без X-Forwarded-For req.ip = адрес сокета.
const TRUST_PROXY = Number(process.env.TRUST_PROXY_HOPS) || 1

// Явно настроенный домен CRM для CSRF-проверки Origin на мутациях — например
// https://crm-nevarium.ru. Не задан по умолчанию: заполняется в деплое (см.
// deploy/.env.example), а в dev/тестах фронт и бэкенд на разных портах, и
// единственного правильного значения нет — там остаётся прежний, менее строгий
// путь сравнения с X-Forwarded-Host.
const APP_ORIGIN = trim(process.env.APP_ORIGIN, 300) || null

// Потолок заметки заявки из формы сайта (символов). Чат (`detail`) остаётся на 1000.
const LEAD_NOTE_MAX = 2000

// Ключ настольного приложения NVizor для /api/nvizor/* (server/nvizor.js). Не задан —
// эти эндпоинты отвечают 503. Задаётся в настройках деплоя, как APP_ORIGIN.
const NVIZOR_APP_TOKEN = trim(process.env.NVIZOR_APP_TOKEN, 200) || null

// База личной ссылки клиента в кабинет на сайте Визора (ADR-019): ссылка — «<база>/#/c/<ключ>».
const CLIENT_CABINET_URL = (trim(process.env.CLIENT_CABINET_URL, 300) || 'https://nevarium-vizor.ru').replace(/\/+$/, '')

/**
 * Журнал запросов Fastify без персональных данных (задание сайта 2026-12-11): по умолчанию он пишет на каждый запрос полный адрес
 * (с параметрами: `code`, `state`, `device_id` возврата от Яндекса и VK) и IP клиента — в лог платформы. Оставляем метод и путь без
 * части после `?`; IP и порт не пишем. Логи ошибок и `app.log.*` это не меняет. `logger` — как у Fastify: false | true | объект настроек.
 */
export const safeReqSerializer = (req) => ({ method: req.method, url: String(req.url ?? '').split('?')[0] })
export function safeLogger(logger) {
  if (!logger) return logger
  const base = logger === true ? {} : logger
  return { ...base, serializers: { ...base.serializers, req: safeReqSerializer } }
}

// dbConfig (было dbFile — SQLite-путь; перевод на Postgres, план в nevarium-lab#3):
// строка подключения (DATABASE_URL, прод) ИЛИ уже готовый Pool-совместимый объект
// (тесты — pg-mem). Без аргумента openDb() сама берёт process.env.DATABASE_URL.
export async function buildApp({ dbConfig, secret = 'dev-secret', secure = true, logger = false, staticDir = null, trustProxy = TRUST_PROXY, appOrigin = APP_ORIGIN, nvizorToken = NVIZOR_APP_TOKEN, cabinetBaseUrl = CLIENT_CABINET_URL, mailer = createMailer(), s3 = createS3(), photoLimitBytes = (Number(process.env.PHOTO_STORAGE_LIMIT_MB) || 1024) * 1024 * 1024, forgotDelayMs = 700, crmBaseUrl = trim(process.env.CRM_BASE_URL, 300) || null, intakeMode = process.env.INTAKE_MODE, intakeAllowedOrigins = process.env.INTAKE_ALLOWED_ORIGINS } = {}) {
  // Режим «приём закрыт» (ADR-026). Разбирается ДО открытия базы: опечатка в INTAKE_MODE — ошибка запуска, а не молча открытый приём.
  const intake = createIntake({ mode: intakeMode, allowedRaw: intakeAllowedOrigins, devLocalhost: !secure })
  const db = await openDb(dbConfig)
  // trustProxy — число доверенных прокси-хопов, НЕ `true`. С `true` Fastify берёт
  // самый левый X-Forwarded-For как req.ip, а его подставляет клиент — тогда всё,
  // что смотрит на req.ip, обманывается сменой заголовка. Безопасность логина от
  // этого больше не зависит (троттлинг ключуется по email, см. ниже), но req.ip
  // ещё нужен антиспаму заявок (leadSuspicious) и логам. С числом N доверяем N
  // хопам с правого края, где реальный прокси проставил IP. На App Platform перед
  // контейнером один прокси → 1; за ним внешний клиент не может подделать свой IP
  // (его инъекция остаётся левее доверенного хопа). Если у Timeweb окажется больше
  // хопов, req.ip выродится в общий IP прокси — антиспам станет глобальнее, не
  // слабее. Подкручивается переменной TRUST_PROXY_HOPS без правки кода.
  const app = Fastify({ logger: safeLogger(logger), trustProxy })
  app.register(cookie)
  app.decorate('db', db)

  // Заголовки безопасности на ВСЕ ответы (API, статика, ошибки) — hardening, не
  // бизнес-логика. onRequest, чтобы попали и на файлы плагина статики, и на 4xx/5xx.
  // CSP подобран под реальный фронт: единственный внешний ресурс — Google Fonts
  // (index.html), скрипт и стили самохостятся (Vite → /assets), инлайн-скриптов нет,
  // поэтому script-src 'self'. 'unsafe-inline' только в style-src — React расставляет
  // инлайновые style-атрибуты; инъекция стиля несравнимо безобиднее инъекции скрипта.
  const CSP = [
    "default-src 'self'",
    "base-uri 'self'",
    "object-src 'none'",
    "frame-ancestors 'none'",
    "form-action 'self'",
    "img-src 'self' data:",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com",
    "connect-src 'self'",
  ].join('; ')
  app.addHook('onRequest', async (req, reply) => {
    reply.header('X-Content-Type-Options', 'nosniff')
    reply.header('X-Frame-Options', 'DENY')
    reply.header('Referrer-Policy', 'strict-origin-when-cross-origin')
    // HSTS браузер применяет только по HTTPS; за прокси App Platform TLS терминируется
    // на Caddy, а до контейнера доходит http — заголовок всё равно валиден для клиента.
    reply.header('Strict-Transport-Security', 'max-age=31536000; includeSubDomains')
    reply.header('Content-Security-Policy', CSP)
  })

  // Приём закрыт (INTAKE_MODE=closed, ADR-026): публичные маршруты приёма данных людей принимают только домены стендов.
  // Именно onRequest: отказ приходит ДО разбора тела (фото — до 15 МБ) и до записи чего-либо, включая ключ идемпотентности.
  // CORS-заголовок ставим, чтобы сайт мог прочитать отказ, а не получил слепую ошибку CORS. Маршрут — по шаблону (routeOptions.url),
  // не по req.url: закодированный адрес (`/api/%6Ceads`) ведёт на тот же маршрут и мимо проверки не пройдёт.
  app.addHook('onRequest', async (req, reply) => {
    if (!intake.closed || req.method !== 'POST' || !INTAKE_ROUTES.has(req.routeOptions?.url)) return
    if (intake.accepts(req.headers.origin)) return
    intake.noteRefused(req.headers.origin, now())
    await applyLeadCors(req, reply)
    return reply.code(403).send({ error: 'intake_closed' })
  })

  // «Не дождались барьера обслуживания» — это НЕ сбой приложения, а «идёт
  // восстановление базы, повторите». Отдаём 503, а не 500: 5xx сайты и так трактуют
  // как повторяемое, но 503 честно называет причину, и в логи не сыпятся ложные
  // стектрейсы во время планового восстановления (см. maintenanceBarrier).
  app.setErrorHandler((err, req, reply) => {
    // Не дождались блокировки — 503, а не 500. Кроме самого барьера сюда попадают
    // и построчные блокировки (`SELECT ... FOR UPDATE` в PATCH, DELETE, обезличивании):
    // потолок ожидания задан на весь пул, поэтому 55P03 может прилететь из любого
    // места транзакции, а не только из maintenanceBarrier (найдено независимым ревью).
    // 40P01 — взаимная блокировка, тоже повторяемое состояние, а не порча данных.
    const sqlState = String(err?.code ?? '')
    if (err?.maintenanceBusy || sqlState === '55P03' || sqlState === '57014' || sqlState === '40P01') {
      req.log?.warn?.({ url: req.url, sqlState }, 'запрос отклонён: база занята (вероятно, идёт восстановление)')
      return reply.code(503).send({ error: 'maintenance', hint: 'база занята, повторите запрос' })
    }
    // Клиентские ошибки (4xx: битый JSON, тело велико, валидация) сохраняют свой
    // статус и безопасное сообщение Fastify. Непредвиденные серверные (5xx / без
    // статуса) — наружу обобщённо: текст JS/SQL-ошибки мог бы раскрыть схему БД или
    // инфраструктуру (Codex-аудит). Детали — только в серверный лог.
    const status = err?.statusCode || 500
    if (status >= 500) {
      req.log?.error?.({ err: String(err?.stack || err), url: req.url }, 'необработанная ошибка запроса')
      return reply.code(500).send({ error: 'internal' })
    }
    reply.send(err)
  })

  // Скользящее окно per-IP для публичного приёма лидов: не отбрасываем,
  // а помечаем «подозрительный» (CGNAT в РФ делает ложные срабатывания реальными).
  // Map живёт в инстансе приложения; пустые ключи выметаются периодически,
  // иначе публичный endpoint растил бы память по одному ключу на IP.
  // Потолок числа IP-ключей в лимитерах памяти: спрей уникальных IP (ботнет или
  // сломанный trustProxy) не должен растить Map безгранично между чистками leadSweep
  // (Codex-аудит). Вытесняем только «холодные» записи (не под лимитом) с самых
  // старых — Map хранит порядок вставки; горячий (флудящий) IP не трогаем, иначе
  // вытеснение само сбросит его счётчик. Все горячие → не вытесняем, рост и так
  // ограничен окном и периодической чисткой.
  const MAX_IP_BUCKETS = 20000
  function capBuckets(store, isHot) {
    if (store.size < MAX_IP_BUCKETS) return
    for (const [k, v] of store) {
      if (!isHot(v)) { store.delete(k); return }
    }
  }
  const leadHits = new Map()
  function leadSuspicious(ip) {
    const nowMs = Date.now()
    const existing = leadHits.get(ip)
    if (!existing) capBuckets(leadHits, (l) => l.length > LEAD_MAX_PER_WINDOW)
    const list = (existing || []).filter((t) => nowMs - t < LEAD_WINDOW_MS)
    list.push(nowMs)
    leadHits.set(ip, list)
    return list.length > LEAD_MAX_PER_WINDOW
  }
  // Жёсткий потолок поверх мягкого leadSuspicious (ТЗ сайта Визор, п.1.2,
  // docs/CRM-REQUIREMENTS.md в G:\nevarium_vizor). leadSuspicious специально
  // никогда не отказывает (см. выше) — но совсем без верхней границы публичный
  // эндпоинт беззащитен перед прямым POST в обход браузера: адреса и структура
  // payload видны в открытом JS-бандле сайта, curl их бьёт напрямую, минуя всю
  // клиентскую защиту (honeypot, maxLength). Порог здесь НАМНОГО щедрее примера
  // из ТЗ («5 за 10 минут») — тот заденет офис на одном IP/CGNAT после пары
  // настоящих заявок подряд, а весь смысл мягкого лимита выше — не отказывать
  // именно таким. Раздельные счётчики на leads и pd-requests: флуд одного не
  // должен спускать лимит соседнему. При превышении — 429 (сайт трактует его как
  // «доставка не подтверждена, повторить с тем же Idempotency-Key» — заявка не
  // теряется, если идемпотентность включена, см. ниже).
  const HARD_LIMIT_WINDOW_MS = 10 * 60_000
  const HARD_LIMIT_MAX = 30
  const hardHits = { leads: new Map(), pd_requests: new Map(), client_summary: new Map(), auth_forgot: new Map(), auth_token: new Map(), lead_photos: new Map(), client_upload: new Map(), site_visits: new Map(),
    yandex_start: new Map(), yandex_callback: new Map(), yandex_exchange: new Map(), yandex_unlink: new Map(),
    vk_start: new Map(), vk_callback: new Map(), vk_exchange: new Map(), vk_unlink: new Map() }
  // Фото: до 10 файлов на заявку, поэтому потолок на IP выше, чем у заявок (30), но тоже конечный.
  // Счётчик посещений (ADR-027): каждая открытая страница — запрос; за общим IP (CGNAT) много людей.
  const HARD_LIMIT_MAX_BY_SCOPE = { lead_photos: 120, client_upload: 300, site_visits: 600 }
  // Массив на IP держим ОГРАНИЧЕННЫМ: раз решили «уже сверх лимита», новые метки
  // времени больше не добавляем — независимая проверка нашла, что без этого сам
  // счётчик становится усилителем атаки: при затяжном флуде массив растёт на каждый
  // запрос без верхней границы, а filter() каждый раз перебирает его целиком —
  // O(n²) суммарно и неограниченная память ровно во время атаки, которую лимитер
  // должен сдерживать. Раз список уже не растёт после HARD_LIMIT_MAX, filter() и
  // при непрерывном флуде остаётся O(HARD_LIMIT_MAX) — константа, не размер атаки.
  function hardRateLimited(scope, ip) {
    const nowMs = Date.now()
    const store = hardHits[scope]
    const max = HARD_LIMIT_MAX_BY_SCOPE[scope] ?? HARD_LIMIT_MAX
    const existing = store.get(ip)
    if (!existing) capBuckets(store, (l) => l.length >= max)
    const list = (existing || []).filter((t) => nowMs - t < HARD_LIMIT_WINDOW_MS)
    if (list.length >= max) {
      store.set(ip, list)
      return true
    }
    list.push(nowMs)
    store.set(ip, list)
    return false
  }

  // Глобальная квота на проект — ТОЛЬКО для /api/leads (ТЗ сайта Визор, §1.2:
  // «глобальная квота на проект, чтобы всплеск не выел лимиты уведомлений» +
  // «защита downstream: если новая заявка триггерит письмо/телеграм, лимитировать
  // и это»). hardRateLimited выше лимитирует ОДИН IP — распределённый всплеск
  // (много разных адресов, вирусный пост, скоординированная атака) им не ловится:
  // суммарный поток на один проект ничем не ограничен.
  //
  // Гейт ТОЛЬКО на enqueue(), никогда на приём (независимая проверка, раунд 17):
  // первая версия отвечала 429 и НЕ сохраняла заявку — для /api/pd-requests это была
  // дешёвая неаутентифицированная DoS на срок по 152-ФЗ. Заявка/запрос сохраняется
  // всегда, как и остальной приём в этом файле (ADR-006); квота решает только судьбу
  // уведомления.
  //
  // /api/pd-requests этим механизмом ВООБЩЕ НЕ пользуется (независимая проверка,
  // раунд 19): даже гейт «только на уведомление» здесь не годится — пропущенный ПИНГ
  // о запросе на удаление/доступ ПДн означает, что сотрудник узнает о нём, только
  // если сам откроет /crm/privacy, а полагаться на это при легальном 10-дневном
  // сроке — тот же класс риска, что и блокировка приёма из раунда 17, просто мягче
  // на один шаг. Дёшево устроить: 30 запросов с ОДНОГО IP (per-IP лимит это
  // разрешает) гасят бюджет проекта на час. У лидов цена пропуска — коммерческое
  // неудобство (инбокс всё равно показывает всё), у ПДн-запроса — кандидат на жалобу
  // в РКН. /api/pd-requests уведомляет БЕЗУСЛОВНО на каждый принятый запрос; outbox
  // асинхронный, с ретраями (server/telegram.js) — всплеск встанет в очередь и
  // рассосётся, не уронит ничего.
  // Осознанный остаточный риск для leads: без гейта на приём распределённый флуд
  // (много IP, каждый под hardRateLimited) может неограниченно растить contacts/
  // deals. Принято намеренно — рост БД от спама чинится вручную (bulk-delete из
  // CRM), а пропущенный ПДн-дедлайн не чинится ничем; hardRateLimited остаётся
  // первой линией защиты от ОДНОГО источника, что и раньше.
  //
  // Ключевое пространство — число проектов (сейчас 2, см. таблицу projects), расти
  // неоткуда: в отличие от hardHits/leadHits (ключ — IP, потенциально безграничный),
  // вытеснение здесь не нужно.
  //
  // Состояние — Map в памяти процесса, обнуляется рестартом/передеплоем (независимая
  // проверка, раунд 20). Тот же характер, что у ВСЕХ остальных счётчиков в этом файле
  // и в auth.js (hardHits, leadHits, accounts/volatile_) — не новое ограничение этой
  // квоты, а уже принятое во всём проекте следствие однопроцессного деплоя (ADR-003/
  // 008, App Platform без внешнего кэша). Раньше это было безопасно принять, потому
  // что цена промаха — задержка входа/лишняя пометка suspicious. Здесь цена ещё ниже,
  // чем везде: после раундов 17 и 19 эта квота НИКОГДА не блокирует приём — только
  // решает, слать ли ещё уведомление. Рестарт посреди насыщенного часа в худшем
  // случае даёт ещё до 60 уведомлений о лидах сверху — не потерю данных и не
  // пропущенный дедлайн (для ПДн-запросов квоты вообще нет, см. выше). Строить под
  // это отдельное durable-хранилище значило бы решать проблему, которую не решает
  // ни один другой лимитер в проекте — непропорционально цене промаха.
  const LEAD_PROJECT_QUOTA_WINDOW_MS = 60 * 60_000
  const LEAD_PROJECT_QUOTA_MAX = 60
  const leadProjectHits = new Map()
  // Когда проект в последний раз уведомляли о насыщении бюджета (независимая
  // проверка, раунд 23): без явного сигнала насыщение неотличимо от затишья —
  // «нет уведомлений о лидах» выглядит одинаково и когда лидов правда нет, и когда
  // их слишком много. Один сигнал на окно на проект, не на каждую заблокированную
  // заявку — иначе сам сигнал стал бы тем потоком, который призван предотвращать.
  const leadQuotaWarnedAt = new Map()
  /** true — бюджет уведомлений о лидах на проект ещё не исчерпан (можно enqueue). */
  /** `runner` — обязательно передавать `tx`, если вызов идёт ИЗНУТРИ транзакции.
   * Ветка исчерпанного бюджета сама обращается к базе (читает проект и ставит
   * эскалационное уведомление), и через пул это означало бы захват ВТОРОГО
   * соединения при уже удерживаемом первом: на маленьком пуле — верный тупик, а
   * эскалационное уведомление коммитилось бы независимо от судьбы самой заявки
   * (найдено независимым ревью). */
  // Проект, по которому эскалационное уведомление поставлено в очередь, но ещё не
  // закоммичено. Отметку в leadQuotaWarnedAt ставим только после успешного коммита —
  // см. комментарий внутри.
  let pendingQuotaWarn = null
  async function leadNotifyBudgetOk(projectId, runner = db) {
    pendingQuotaWarn = null
    const nowMs = Date.now()
    const list = (leadProjectHits.get(projectId) || []).filter((t) => nowMs - t < LEAD_PROJECT_QUOTA_WINDOW_MS)
    if (list.length >= LEAD_PROJECT_QUOTA_MAX) {
      leadProjectHits.set(projectId, list)
      const warnedAt = leadQuotaWarnedAt.get(projectId) || 0
      if (nowMs - warnedAt >= LEAD_PROJECT_QUOTA_WINDOW_MS) {
        // Отметку «уже предупредили» ставит ВЫЗЫВАЮЩИЙ после коммита, не мы здесь
        // (найдено red team): пометка в памяти откат не переживает, а вот заглушить
        // эскалацию на целый час она успевала. Откаты как раз наиболее вероятны во
        // время восстановления — то есть ровно тогда, когда идёт наплыв, и владелец
        // получил бы вместо предупреждения тишину, неотличимую от затишья.
        pendingQuotaWarn = projectId
        const project = await runner.prepare('SELECT display_name FROM projects WHERE id = ?').get(projectId)
        await enqueue(runner, 'text', {
          text: [
            '⚠️ <b>Много заявок за час</b>',
            `Проект: ${project?.display_name || projectId}`,
            `Уведомления о новых лидах временно скрыты (лимит ${LEAD_PROJECT_QUOTA_MAX}/час) — все заявки уже в инбоксе CRM.`,
          ].join('\n'),
        })
      }
      return false
    }
    list.push(nowMs)
    leadProjectHits.set(projectId, list)
    return true
  }

  // Гигиена API (ТЗ сайта Визор, §1.5: «отклонять неизвестные поля»). Здесь — НЕ
  // жёсткий отказ: 400 на любое незнакомое поле нарушил бы центральный принцип
  // проекта «заявку не отвергаем никогда» (ADR-006/011) — рассинхрон версий клиента
  // и сервера (сайт добавил поле раньше, чем CRM научилась его понимать) тихо ронял
  // бы ВСЕ заявки разом, а не только вредные. Вместо отказа — предупреждение в лог:
  // видимость есть, приём не рвётся. Значения полей не логируем (свободный текст,
  // потенциально ПДн) — только имена ключей.
  const LEAD_FIELDS = new Set(['name', 'contact', 'task', 'note', 'source', 'website', 'consent', 'project', 'request_id', 'scale', 'detail', 'transcript',
    'plan', 'invoice_channel', 'invoice_contact', 'attribution', 'email'])
  const PD_REQUEST_FIELDS = new Set(['contact', 'kind', 'note', 'website', 'project', 'request_id'])
  const CONSENT_FIELDS = new Set(['version', 'text', 'accepted_at'])
  // Ограничения на сам лог (независимая проверка, раунд 27): ключи JSON-объекта —
  // такой же недоверенный, произвольной длины ввод, как и значения — bodyLimit
  // (65536) не мешает ОДНОМУ ключу занять почти всё тело. Без потолка здесь лог-
  // строка от одного запроса могла бы разрастись почти до размера всего bodyLimit —
  // тот самый «объём в логи» риск, которого вызов и должен избегать. Обрезаем
  // каждое имя и их количество — независимо от вызывающего кода.
  function warnUnknownFields(scope, body, allowed) {
    const unknown = Object.keys(body).filter((k) => !allowed.has(k)).slice(0, 20).map((k) => k.slice(0, 100))
    if (unknown.length) app.log?.warn?.({ scope, unknown }, 'публичный приём: неизвестные поля в теле запроса')
  }

  // Срок хранения idempotency_keys — сильно больше любого разумного окна ретраев
  // (сайт ждёт таймаут 10 с и предлагает повтор человеку, не часами) но не вечно:
  // независимая проверка указала, что публичный неаутентифицированный эндпоинт без
  // потолка на хранение — durable-поверхность для флуда уникальными ключами (в
  // отличие от leadHits/hardHits, это таблица в БД на диске, не Map в памяти,
  // которая хотя бы обнуляется рестартом). Сутки — с большим запасом.
  const IDEMPOTENCY_RETENTION_MS = 24 * 60 * 60_000

  // Аренда на НЕЗАВЕРШЁННЫЙ захват ключа (status_code IS NULL). Обработка, которая
  // не уложилась в это время, считается брошенной — её ключ можно перезахватить
  // (см. idempotencyClaim). Минута: честный путь — несколько INSERT'ов в одной
  // транзакции, доли секунды даже при плохой сети, так что ложный перехват живой
  // обработки практически исключён; а вот держать человека у формы сутками из-за
  // однажды умершего процесса — нельзя.
  const IDEMPOTENCY_LEASE_MS = 60_000

  const leadSweep = setInterval(() => {
    const nowMs = Date.now()
    for (const [ip, list] of leadHits) {
      if (!list.length || nowMs - list[list.length - 1] > LEAD_WINDOW_MS) leadHits.delete(ip)
    }
    for (const store of Object.values(hardHits)) {
      for (const [ip, list] of store) {
        if (!list.length || nowMs - list[list.length - 1] > HARD_LIMIT_WINDOW_MS) store.delete(ip)
      }
    }
    // .run() теперь асинхронный (сетевой запрос к Postgres) — колбэк setInterval
    // синхронный, дождаться его тут нечем, поэтому .catch() вместо try/catch:
    // фоновая уборка не обязана блокировать тик, а её ошибку (например, база уже
    // закрыта при выключении — onClose гонится с последним тиком интервала) нельзя
    // ронять процессом из-за фонового обслуживания.
    db.prepare('DELETE FROM idempotency_keys WHERE created_at < ?')
      .run(new Date(nowMs - IDEMPOTENCY_RETENTION_MS).toISOString())
      .catch(() => {})
  }, 5 * 60_000)
  leadSweep.unref?.()
  app.addHook('onClose', (_i, done) => {
    clearInterval(leadSweep)
    done()
  })

  // Идемпотентность публичного приёма (ТЗ сайта, п.1.1). Сайт при таймауте/обрыве
  // повторяет POST с ТЕМ ЖЕ ключом (заголовок Idempotency-Key ИЛИ поле request_id
  // в теле — оба, на случай если прокси срежет нестандартный заголовок). Повтор
  // обязан вернуть тот же код ответа, а не создать вторую заявку/запрос — для
  // запроса по ПДн дубль это ещё и второй 10-дневный срок по 152-ФЗ.
  //
  // Гонка «двое читают один ключ одновременно» БОЛЬШЕ НЕ полагается на однопроцессность
  // и синхронность: прежний аргумент («better-sqlite3 синхронный, между проверкой и
  // записью нет ни одного await») перестал быть верным с асинхронным pg, и именно
  // поэтому механизм переписан на claim-first — ключ застолбляется UNIQUE-индексом в
  // СУБД ДО бизнес-логики, а не проверяется заранее (см. idempotencyClaim ниже и
  // tryClaimIdempotencyKey в server/db-adapter.js). Атомарность теперь даёт сама база,
  // так что защита не зависит ни от числа процессов, ни от порядка выполнения JS.
  // Не обрезаем длинный ключ до 200 символов — два РАЗНЫХ ключа, различающихся только
  // после символа 200, иначе схлопнулись бы в один и потеряли бы одну из отправок.
  // Контракт сайта — UUID (36 символов), 200 уже щедрый запас; ключ длиннее просто
  // не участвует в идемпотентности (как будто его не прислали), не обрубается вслепую.
  function idempotencyKey(req, b) {
    const raw = String(req.headers['idempotency-key'] ?? '').trim() || String(b?.request_id ?? '').trim()
    return raw.length > 0 && raw.length <= 200 ? raw : ''
  }
  // ОСОЗНАННО ПРИНЯТЫЙ ОСТАТОЧНЫЙ РИСК, поднятый независимой проверкой ЧЕТЫРЕЖДЫ
  // подряд (раунды адверсариального ревью этой сессии) — не оставленный без внимания,
  // а рассмотренный и отклонённый: НЕ сверяем содержимое повтора с исходным (ключ,
  // переиспользованный для ДРУГОГО контента, тихо вернул бы кешированный ответ первой
  // отправки). Это прямо противоречило бы контракту сайта: «ключ одинаковый на всех
  // повторах ОДНОЙ ЛОГИЧЕСКОЙ отправки. Сайт специально НЕ генерирует новый ключ при
  // повторном нажатии» (ТЗ, §1.1, docs/CRM-REQUIREMENTS.md в G:\nevarium_vizor) —
  // переиспользование ключа для РАЗНОГО контента означало бы клиента, нарушающего
  // СОБСТВЕННЫЙ контракт (баг на стороне сайта или чужой интегратор), а не штатный
  // сценарий, который эта система обязана обслуживать. Проверка содержимого добавила
  // бы хеш полезной нагрузки, новую схему и новый код ответа (409), которого сайт
  // вообще не ждёт по своей же таблице интерпретации ответов (2xx/4xx/5xx/429) — не
  // соразмерно риску, который сам контракт объявляет невозможным. Если это когда-нибудь
  // изменится (сайт начнёт легитимно переиспользовать ключи для разного контента) —
  // это отдельная, согласованная с сайтом смена контракта, не тихий фикс здесь.
  //
  // ПЕРЕВОД НА POSTGRES (план в nevarium-lab#3, раздел «Идемпотентность полагается
  // на синхронность SQLite»): прежняя пара idempotencyReplay/idempotencyRecord
  // (check-then-act) была безопасна ТОЛЬКО потому, что между проверкой «ключа ещё
  // нет» и записью бизнес-данных внутри db.transaction() не было ни одного await —
  // синхронный однопоточный better-sqlite3 не оставлял событийному циклу шанса
  // вклиниться вторым запросом на тот же ключ. С асинхронным pg каждый шаг — сетевой
  // round-trip, окно между «проверил» и «записал» открыто, и два параллельных
  // запроса с одним Idempotency-Key могли бы оба пройти проверку. Ниже — claim-first:
  // ключ застолбляется (status_code=NULL) UNIQUE-индексом в БД ДО бизнес-логики,
  // атомарность даёт сама СУБД, не порядок JS (см. tryClaimIdempotencyKey,
  // server/db-adapter.js).
  /**
   * Застолбить ключ идемпотентности ИЛИ получить ответ на то, что с ним уже
   * происходит. requestId пустой (заголовок/поле не прислали) — идемпотентность
   * не участвует вовсе, как и раньше: {claimed:true, id:null}.
   *
   * {claimed:true, id} — ключ наш; вызывающий код ОБЯЗАН в конце (успех или явный
   * терминальный отказ) вызвать idempotencyFinish(id, statusCode), а при настоящей
   * ошибке (не штатный ранний выход) — idempotencyAbandon(id), иначе ключ навечно
   * останется занят NULL'ом и будущие повторы с ним будут молотить впустую.
   *
   * {claimed:false, statusCode} — ключ уже занят: statusCode не null, если ЧЬЯ-ТО
   * попытка (эта же логическая отправка, повтор) уже завершилась терминальным
   * кодом — тот же самый код и надо вернуть. statusCode===null после нескольких
   * попыток дождаться — конкурентная обработка идёт непривычно долго; 429 — тот же
   * код, которым сайт уже понимает «не доставлено, повторите с тем же ключом»
   * (см. hardRateLimited выше), не нужно объяснять новый контракт.
   */
  async function idempotencyClaim(scope, requestId) {
    if (!requestId) return { claimed: true, id: null }
    for (let attempt = 0; attempt < 3; attempt++) {
      const claimedId = await tryClaimIdempotencyKey(db, scope, requestId, now())
      if (claimedId !== null) return { claimed: true, id: claimedId }
      const row = await db.prepare('SELECT id, status_code, created_at FROM idempotency_keys WHERE scope = ? AND request_id = ?').get(scope, requestId)
      if (row && row.status_code !== null) return { claimed: false, statusCode: row.status_code }
      // Ключ занят, но status_code ещё NULL — чужая обработка не успела закончиться.
      // ЛИБО не закончится никогда: процесс, застолбивший ключ, мог умереть между
      // INSERT'ом ключа и своей транзакцией (передеплой, OOM, рестарт контейнера),
      // и тогда обработчик ошибки не отработал — снимать застолбление стало некому.
      // Без аренды такой ключ жил бы до уборщика (IDEMPOTENCY_RETENTION_MS = сутки),
      // а всё это время повторы сайта с ним получали бы 429: человек отправил форму
      // один раз и не может отправить её снова целые сутки.
      //
      // Перезахват брошенного — УДАЛИТЬ просроченную строку и завести НОВУЮ, а не
      // сдвинуть `created_at` у прежней. Разница принципиальная, и первая версия
      // этой правки была из-за неё неверной (поймано независимой проверкой).
      //
      // Аренда — это догадка о том, что прежний владелец мёртв, а не доказательство:
      // ни heartbeat'а, ни таймаута на стороне базы у нас нет. Значит «мёртвый»
      // процесс может ожить (длинная пауза GC, залипшая сеть, медленный ответ базы)
      // и продолжить с того же места. Пока перезахват сохранял ТОТ ЖЕ id, у ожившего
      // оставался годный ключ: он дописывал свою транзакцию и отвечал 204 — второй
      // запрос по ПДн, второе уведомление, второй 10-дневный срок по 152-ФЗ на одно
      // обращение. Хуже того, его поздний обработчик ошибки удалял бы уже ЧУЖОЙ,
      // живой захват.
      //
      // Новая строка получает новый id (IDENTITY их не переиспользует), поэтому у
      // ожившего владельца ключ становится мёртвым сам собой: и idempotencyFinish,
      // и idempotencyAbandon адресуются по id и просто не находят строки. Дальше
      // finish это замечает (см. ниже) и заставляет откатить уже начатую работу.
      // Гонку двух перехватчиков разрешает сама база: удалить строку успеет только
      // один (условный DELETE с RETURNING), а если между его DELETE и INSERT влезет
      // кто-то третий — INSERT упрётся в UNIQUE и вернёт null, и мы просто пойдём
      // на следующий круг цикла, а не присвоим себе чужой захват.
      if (row) {
        const cutoff = new Date(Date.now() - IDEMPOTENCY_LEASE_MS).toISOString()
        if (row.created_at < cutoff) {
          const dropped = await db
            .prepare('DELETE FROM idempotency_keys WHERE id = ? AND status_code IS NULL AND created_at < ? RETURNING id')
            .get(row.id, cutoff)
          if (dropped) {
            const fresh = await tryClaimIdempotencyKey(db, scope, requestId, now())
            if (fresh !== null) return { claimed: true, id: fresh }
          }
        }
      }
      // Короткая пауза и повтор: это простые INSERT/UPDATE, не bcrypt, обычно
      // укладывается в первую же паузу.
      await sleep(150)
    }
    return { claimed: false, statusCode: 429 }
  }
  /** Записать финальный код ответа по застолблённому ключу. id===null — идемпотентность
   * не участвовала (ключ не был прислан) — тихо ничего не делаем.
   *
   * `tx` (необязательный, как у audit()) — выполнить внутри уже открытой транзакции,
   * чтобы «запись создана» и «ключ закрыт успехом» были одним неделимым фактом.
   * Без него между ними есть окно, в котором запись уже есть, а ключ ещё нет —
   * и обработчик ошибки, сняв застолбление, открывает дорогу повтору-дублю. */
  async function idempotencyFinish(id, statusCode, tx = null) {
    // Ключ не присылали — идемпотентность не участвует, владеть нечем: «успех».
    if (id == null) return true
    // `status_code IS NULL` — двойная роль. Во-первых, наш захват мог быть
    // перехвачен по аренде, и тогда строки с этим id уже нет вовсе (перезахват
    // заводит НОВУЮ строку, см. idempotencyClaim) — 0 строк, владение потеряно.
    // Во-вторых, повторно закрыть уже закрытый ключ нельзя: закешированный ответ
    // не должен подменяться задним числом.
    const res = await (tx ?? db)
      .prepare('UPDATE idempotency_keys SET status_code = ? WHERE id = ? AND status_code IS NULL')
      .run(statusCode, id)
    return res.changes === 1
  }
  /** Ошибка «наш захват перехватили» — обработчик обязан откатить свою работу и
   * ответить тем, что уже сделал перехватчик, а не создавать вторую запись. */
  class IdempotencyLost extends Error {
    constructor() {
      super('idempotency_claim_lost')
      this.idempotencyLost = true
    }
  }
  /** Снять застолбление при настоящей ошибке (не штатный ранний выход) — иначе
   * ключ висит с status_code=NULL навсегда, и повтор с ним бьётся в 429 без конца.
   *
   * `status_code IS NULL` в условии — обязательно, а не для красоты. Сценарий,
   * который без него ломается (найден независимой проверкой): транзакция УСПЕШНО
   * коммитит запрос, уведомление и `status_code = 204`, но подтверждение COMMIT
   * теряется по сети. `withTransaction` видит отказ и пробрасывает ошибку, сюда
   * приходит вызов — и безусловный DELETE сносил ключ, у которого закоммичен
   * успешный ответ. Повтор сайта с тем же ключом заводил ВТОРОЙ запрос по ПДн
   * при уже существующем первом. С этим условием завершённый ключ переживает
   * неоднозначный коммит, и повтор получает свой законный кешированный 204. */
  async function idempotencyAbandon(id) {
    if (id == null) return
    await db.prepare('DELETE FROM idempotency_keys WHERE id = ? AND status_code IS NULL').run(id).catch(() => {})
  }

  const getUser = async (req) => {
    const data = verifyToken(req.cookies?.[COOKIE], secret)
    if (!data) return null
    const user = await db.prepare('SELECT id, name, email, role, token_version FROM users WHERE id = ?').get(data.uid)
    if (!user || user.token_version !== data.tv) return null
    return user
  }

  const setSession = (reply, user) => {
    const token = signToken({ uid: user.id, tokenVersion: user.token_version }, secret)
    reply.setCookie(COOKIE, token, { httpOnly: true, sameSite: 'lax', secure, path: '/', maxAge: SESSION_TTL_DAYS * 86400 })
  }
  const clearSession = (reply) => reply.clearCookie(COOKIE, { path: '/' })

  // Auth + Origin-проверка на мутациях для всего /api/crm/*. Async-хук вместо
  // (req, reply, done): getUser теперь сам асинхронный (await до БД) — Fastify
  // поддерживает async preHandler нативно, встроенный done() здесь просто не нужен.
  app.addHook('preHandler', async (req, reply) => {
    // Матчим по КАНОНИЧЕСКОМУ шаблону совпавшего роута, а НЕ по req.url. req.url —
    // сырой, ещё закодированный URL: `/api/%63rm/contacts` не начинается с
    // `/api/crm/`, но роутер Fastify декодирует %63→c и всё равно ведёт на CRM-роут.
    // Матч по req.url пропускал такой запрос МИМО авторизации — полная утечка ПДн без
    // входа (найдено боевым пентестом). routeOptions.url — зарегистрированный шаблон
    // (`/api/crm/contacts/:id`), его кодированием в запросе не подделать. Раскодированный
    // req.url оставлен вторым, fail-safe барьером: если шаблон вдруг недоступен, не
    // пропускаем под видом «не CRM» ничего, что после декодирования смотрит в /api/crm/.
    const canonical = req.routeOptions?.url || ''
    let decoded = req.url
    try { decoded = decodeURIComponent(req.url) } catch { /* битое кодирование — идём с сырым */ }
    if (!canonical.startsWith('/api/crm/') && !decoded.startsWith('/api/crm/')) return
    const user = await getUser(req)
    if (!user) return reply.code(401).send({ error: 'unauthorized' })
    if (req.method !== 'GET') {
      const origin = req.headers.origin
      if (appOrigin) {
        // Независимая проверка нашла: сравнение с X-Forwarded-Host — это сравнение
        // с заголовком, который в общем случае подставляет КЛИЕНТ, а не только
        // прокси (Fastify доверяет ему целиком при любом truthy trustProxy — число
        // хопов защищает разбор X-Forwarded-For как списка, но X-Forwarded-Host не
        // список, там нечего разбирать по хопам). Когда домен CRM настроен явно,
        // сравниваем строго с ним и клиентским заголовкам вообще не доверяем.
        // Отсутствие Origin здесь ТОЖЕ запрещено (в мягком пути ниже — нет): настоящий
        // браузер шлёт Origin на мутирующий fetch даже в пределах одного домена,
        // поэтому легитимный фронт это не заденет, а обходной путь «просто не
        // прислать заголовок» закрывается.
        if (origin !== appOrigin) return reply.code(403).send({ error: 'forbidden' })
      } else if (origin) {
        // APP_ORIGIN не настроен (dev/тесты, где фронт и бэкенд на разных портах,
        // единственного верного значения нет) — прежний, более мягкий путь: за
        // прокси (Caddy/Vite) реальный хост приходит в X-Forwarded-Host.
        const selfHost = req.headers['x-forwarded-host'] || req.headers.host
        // Origin — заголовок клиента, не гарантированно валидный URL: битый Origin
        // роняет new URL() в исключение, а необработанное исключение внутри preHandler
        // отдавало бы 500 вместо честного отказа. Не разобрался — не браузер, отказ.
        let originHost
        try {
          originHost = new URL(origin).host
        } catch {
          return reply.code(403).send({ error: 'forbidden' })
        }
        if (originHost !== selfHost) return reply.code(403).send({ error: 'forbidden' })
      }
    }
    req.user = user
  })

  // Пишем и в лог процесса (удобно смотреть вживую), и в таблицу — логи контейнера
  // на App Platform теряются при передеплое, а след нужен для проверки РКН (ADR-011).
  // runner — по умолчанию пул (db), но принимает tx: вызов ИЗНУТРИ чужой транзакции
  // (PATCH /api/crm/pd-requests, eraseContact) обязан писать НА ТОМ ЖЕ соединении,
  // что и остальные шаги — иначе (пул выдал бы отдельное соединение под каждый
  // запрос) запись аудита закоммитилась бы независимо от исхода транзакции, которую
  // она описывает: полдела отката, полдела нет. У better-sqlite3 (одно соединение
  // на процесс) это было бесплатной гарантией, у pg — нет, нужно явно.
  /**
   * Транзакция мутации, начинающаяся с РАЗДЕЛЯЕМОГО барьера обслуживания
   * (см. maintenanceBarrier в server/db-adapter.js). Использовать везде, где
   * прочитанные данные определяют, что именно будет записано или удалено:
   * иначе чтение может прийтись на состояние ДО восстановления дампа, а запись —
   * уже на восстановленные строки с теми же id, то есть на чужие данные.
   * Разделяемые барьеры друг с другом не конфликтуют — обычная работа идёт
   * параллельно, как и раньше; ждать приходится только импорту и во время импорта.
   */
  const withMutation = (fn) =>
    withTransaction(db.pool, async (tx) => {
      await maintenanceBarrier(tx)
      return fn(tx)
    })

  registerNvizorRoutes(app, { db, token: nvizorToken, withMutation, now })

  // contactId — номер карточки клиента, к которому относится запись (ADR-034): по нему удаление и обезличивание контакта
  // стирают номер карточки в его записях (server/audit.js). Запись о клиенте без него переживёт удаление с номером.
  const audit = async (req, action, entity, id, detail = '', runner = db, contactId = null) => {
    // В лог процесса (а значит, в журнал платформы, который CRM не может почистить) — только вид действия: ни номера
    // записи, ни текста с номером карточки (ADR-034).
    app.log?.info?.({ user: req.user?.email, action, entity }, 'mutation')
    // Возвращает { id, at } записи — акт об уничтожении копирует её в выгрузку из журнала (ADR-036); при сбое снаружи — null.
    const at = now()
    try {
      const info = await runner.prepare('INSERT INTO audit_log (user_id, user_email, action, entity, entity_id, detail, created_at, contact_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING id')
        .run(req.user?.id ?? null, req.user?.email ?? '', action, entity, id ?? null, trim(detail, 500), at, contactId ?? null)
      return { id: info?.lastInsertRowid ?? null, at }
    } catch (err) {
      // ВНУТРИ транзакции ошибку глушить НЕЛЬЗЯ — только снаружи. Разница не
      // стилистическая: в PostgreSQL любой упавший оператор переводит транзакцию в
      // состояние отказа, и последующий COMMIT молча выполняется как ROLLBACK, без
      // ошибки. То есть проглоченная здесь ошибка отменяла бы всю операцию, которую
      // эта запись описывает, а обработчик всё равно отвечал бы 200: правка исчезла,
      // сообщений нет. Это ровно противоположно смыслу параметра `runner` (см.
      // комментарий выше: запись аудита обязана разделить судьбу транзакции).
      //
      // Снаружи транзакции прежнее поведение сохраняется: потерянная строка журнала
      // не повод отменять сохранение контакта.
      if (runner !== db) throw err
      app.log?.warn?.(`audit: не удалось записать: ${err}`)
      return null
    }
  }

  registerNvizorAdminRoutes(app, { db, withMutation, audit, now, mskToday })

  // Учётная запись и настройки администратора (ADR-020): профиль, смена email/пароля,
  // восстановление пароля по почте, «выйти везде», история входов, настройки CRM.
  registerAccountRoutes(app, {
    db, withMutation, audit, now, mailer, hardRateLimited, setSession, clearSession, forgotDelayMs,
    baseUrl: crmBaseUrl || appOrigin,
    log: app.log,
  })

  // Тарифы клиентов (ADR-019, контракт nevarium_vizor/docs/SUBSCRIPTIONS.md): /api/nvizor/
  // entitlements/* под ключом приложения (хук nvizor.js), /api/crm/* под входом в CRM,
  // /api/client/summary — публичный, с тем же CORS и лимитом по IP, что приём заявок.
  // OPTIONS для публичных маршрутов сайта: домены из projects.origins, метод POST, разрешённые заголовки — свои у каждого маршрута.
  const corsPreflightFor = (allowHeaders) => async (req, reply) => {
    if (!(await leadOriginAllowed(req.headers.origin))) return reply.header('vary', 'Origin').code(403).send()
    return reply
      .header('vary', 'Origin')
      .header('access-control-allow-origin', req.headers.origin)
      .header('access-control-allow-methods', 'POST, OPTIONS')
      .header('access-control-allow-headers', allowHeaders)
      .header('access-control-max-age', '86400')
      .code(204)
      .send()
  }

  // Приём фото/видео этапа по личной ссылке, PDF-отчёты в кабинете, выдача файлов NVizor (ADR-025, задание сайта 2026-10-20).
  const uploads = createUploads({
    db, s3, withMutation, audit, now, mskToday, hardRateLimited, enqueue, cabinetBaseUrl,
    applyCors: (req, reply) => applyLeadCors(req, reply),
    corsPreflight: corsPreflightFor,
    projectId: async () => (await resolveProjectId('nevarium-vizor')) || DEFAULT_PROJECT_ID,
  })

  // Вход клиента в кабинет через Яндекс ID (ADR-029). Ключи приложения — только в окружении Timeweb; без них маршрут start
  // отвечает 503, а /api/client/summary не отдаёт поле `auth` (сайт прячет блок). Адрес возврата зарегистрирован в Яндексе точно.
  const yandexBase = String(crmBaseUrl || appOrigin || '').trim().replace(/\/+$/, '')
  const yandexId = trim(process.env.YANDEX_OAUTH_CLIENT_ID, 200)
  const yandexSecret = trim(process.env.YANDEX_OAUTH_CLIENT_SECRET, 300)
  const yandexConfig = yandexId && yandexSecret && yandexBase
    ? { clientId: yandexId, clientSecret: yandexSecret, redirectUri: `${yandexBase}/api/client/auth/yandex/callback` }
    : null
  // VK ID (ADR-031): приложение «Публичное» — секрета при обмене кода нет, нужен только ID приложения. Адрес возврата зарегистрирован в VK точно.
  const vkId = trim(process.env.VK_OAUTH_CLIENT_ID, 200)
  const vkConfig = vkId && yandexBase
    ? { clientId: vkId, redirectUri: `${yandexBase}/api/client/auth/vk/callback` }
    : null

  registerEntitlementRoutes(app, {
    db, withMutation, audit, now, mskToday, cabinetBaseUrl,
    authProviders: [yandexConfig && 'yandex', vkConfig && 'vk'].filter(Boolean),
    summaryExtras: uploads.summaryExtras,
    projectId: async () => (await resolveProjectId('nevarium-vizor')) || DEFAULT_PROJECT_ID,
    hardRateLimited,
    applyCors: (req, reply) => applyLeadCors(req, reply),
    corsPreflight: async (req, reply) => {
      if (!(await leadOriginAllowed(req.headers.origin))) return reply.header('vary', 'Origin').code(403).send()
      return reply
        .header('vary', 'Origin')
        .header('access-control-allow-origin', req.headers.origin)
        .header('access-control-allow-methods', 'POST, OPTIONS')
        .header('access-control-allow-headers', 'content-type')
        .header('access-control-max-age', '86400')
        .code(204)
        .send()
    },
  })

  const clientAuthDeps = {
    db, withMutation, audit, now, mskToday, hardRateLimited, cabinetBaseUrl,
    originAllowed: (origin) => leadOriginAllowed(origin),
    applyCors: (req, reply) => applyLeadCors(req, reply),
    corsPreflight: corsPreflightFor('content-type'),
    // Позднее связывание: тесты подменяют globalThis.fetch, живой провайдер им не нужен.
    fetchImpl: (...args) => globalThis.fetch(...args),
  }
  registerYandexAuth(app, { ...clientAuthDeps, config: yandexConfig })
  registerVkAuth(app, { ...clientAuthDeps, config: vkConfig })

  // Фото объекта из формы заявки (ADR-022, задание сайта 2026-10-16, часть Б): приём по request_id
  // заявки (окно 60 минут), хранение в приватном S3, просмотр — только вошедшим.
  registerPhotoRoutes(app, {
    db, s3, withMutation, audit, now, hardRateLimited, enqueue,
    limitBytes: photoLimitBytes,
    // Общий фоновый проход раз в минуту: очистка и уведомления приёма этапа + очередь писем клиентам (выключена настройкой).
    extraSweep: async () => {
      // Копии актов об уничтожении — в бакет (ADR-036): новые и изменённые, до 20 за проход.
      try { await backupActs({ db, s3, now, log: app.log }) } catch (err) { app.log?.warn?.({ code: err?.code }, 'acts: backup pass failed') }
      await uploads.sweep()
      await runClientMailQueue(db, { mailer, now, mskToday, cabinetBaseUrl, audit, log: app.log })
    },
    applyCors: (req, reply) => applyLeadCors(req, reply),
    corsPreflight: async (req, reply) => {
      if (!(await leadOriginAllowed(req.headers.origin))) return reply.header('vary', 'Origin').code(403).send()
      return reply
        .header('vary', 'Origin')
        .header('access-control-allow-origin', req.headers.origin)
        .header('access-control-allow-methods', 'POST, OPTIONS')
        .header('access-control-allow-headers', 'content-type, x-photo-index, x-file-name, idempotency-key')
        .header('access-control-max-age', '86400')
        .code(204)
        .send()
    },
  })
  uploads.register(app)

  // ---------- auth ----------
  // bodyLimit занижен до 4 КБ: логин принимает только email+пароль, а стандартный
  // потолок Fastify ~1 МБ — публичный неаутентифицированный роут, где параллельные
  // крупные JSON-тела разбирались бы в память ДО admitLoginRequest() (Codex-аудит).
  app.post('/api/auth/login', { bodyLimit: 4096 }, async (req, reply) => {
    // Потолок на ЗАПРОС, до всего остального: reserveVerify резервирует слот
    // синхронно (закрывает гонку «проверил — потом сделал»), но сама фаза ожидания
    // своего слота ничем не была ограничена по числу одновременных ожидающих —
    // независимая проверка (Codex, 6-й раунд) нашла, что это истощение ресурсов
    // само по себе, раньше, чем дело дойдёт до bcrypt-очереди. Потолок общий на все
    // email — ничего не выдаёт про конкретный аккаунт, троттлинг ключа не трогает.
    if (!admitLoginRequest()) return reply.code(503).send({ error: 'overloaded' })
    try {
      const email = trim(req.body?.email, 200).toLowerCase()
      const password = String(req.body?.password ?? '')
      // Логин не отвечает 401-до-проверки по конкретному аккаунту нигде: отказ до
      // проверки пароля позволял бы любому, кто знает адрес владельца (а он
      // опубликован на сайте), запереть его в CRM пятью запросами. Вместо отказа —
      // очередь на проверку (reserveVerify), и верный пароль проходит, как только
      // слот подошёл. Ответы всегда 401 или 200, поэтому по коду ответа тоже ничего
      // не утекает (503 выше — про общую перегрузку сервера, не про этот email).
      const emailKey = `email:${email}`
      // Слот резервируем СИНХРОННО, до первого await, и для ЛЮБОГО email — существует
      // аккаунт или нет. Синхронность закрывает гонку «проверил — потом сделал»: иначе
      // пачка параллельных запросов читает старое значение и проходит лимит целиком.
      // Одинаковость для существующих и несуществующих закрывает оракул: если ждать
      // только на реальных адресах, разница во времени ответа сама выдаёт, какой
      // аккаунт есть.
      // Пользователя ищем здесь же — с pg поиск асинхронный (сетевой round-trip),
      // не синхронный, как было с better-sqlite3, поэтому await ЕСТЬ, до
      // reserveVerify. Это не открывает ту гонку, от которой была вся эта
      // синхронность: reserveVerify (auth.js) сам по себе не содержит ни одного
      // await — его чтение-и-запись счётчика остаётся одним неразрывным тактом
      // JS, кто бы его ни вызвал и сколько бы запросов ни ждало на await выше.
      // Существующие аккаунты получают корзину в невытесняемом хранилище — иначе
      // спрей мусорных адресов выбивал бы корзину владельца и тем самым сбрасывал
      // его лимит.
      const user = await db.prepare('SELECT * FROM users WHERE email = ?').get(email)
      const emailWait = reserveVerify(emailKey, { durable: Boolean(user) })

      // Ждём свой слот. Отказ ЗДЕСЬ, до какой-либо проверки, был бы плохим: атакующий,
      // держа очередь резервирования переполненной, не давал бы владельцу дойти даже
      // до попытки войти. Ниже, после ожидания, ограничение другого рода — не отказ,
      // а решение «настоящий bcrypt или дешёвая заглушка», см. verifyOrFake.
      if (emailWait) await sleep(emailWait)

      // Несуществующий email — ВСЕГДА fakeVerifyDelay, и ВСЕГДА мимо очереди bcrypt.
      // Раньше первые THROTTLE_IP_FREE_ATTEMPTS несуществующих email на IP шли на
      // настоящий bcrypt (против DUMMY_PASSWORD_HASH) и тоже вставали в общий шлюз —
      // а для КАЖДОГО нового уникального email слот резервируется мгновенно (это его
      // первое обращение, emailWait=0). Независимая проверка поймала: поток из тысяч
      // уникальных несуществующих адресов уходил в ту же очередь, что и настоящий
      // логин владельца, и вставал впереди него — без потолка на длину очереди
      // владелец ждал бы весь этот поток целиком. fakeVerifyDelay же не тратит CPU —
      // это просто setTimeout, параллелить его безопасно и незачем через что-либо
      // проводить: тайминг совпадает с реальным bcrypt (self-calibrated, см. auth.js).
      //
      // Существующий email тоже больше не идёт в очередь безусловно: verifyOrFake
      // (auth.js) пускает на реальный bcrypt не больше MAX_QUEUED_PER_KEY проверок
      // ОДНОГО ключа одновременно, а сверх потолка — тот же дешёвый fakeVerifyDelay.
      // Это закрывает находку Codex: флуд на известный email владельца (он опубликован
      // на сайте) раньше вставал в serializeVerify БЕЗ ограничения на длину очереди —
      // при тысячах параллельных попыток владелец мог ждать очередь целиком (~20 минут
      // при 5000 попытках).
      //
      // req.ip — источник для ВТОРОГО потолка (MAX_QUEUED_PER_SOURCE) внутри
      // verifyOrFake: без него первая версия потолка была гонкой за свободный слот,
      // которую при НЕПРЕРЫВНОМ флуде с одного адреса атакующий выигрывал числом
      // попыток. Один слот на источник гарантирует: попытка с ДРУГОГО адреса, чем у
      // атакующего, всегда находит свободный слот немедленно. req.ip в этом деплое
      // доверенный (TRUST_PROXY_HOPS, см. выше), не подделывается клиентским
      // заголовком. Осознанный остаточный риск (Codex, 6-й раунд): если владелец
      // физически окажется за тем же внешним IP, что и атакующий (CGNAT, офисный
      // NAT — в РФ не редкость, см. leadSuspicious про ту же тему на приёме заявок),
      // источниковый потолок не различает их — как и распределённая атака с
      // MAX_QUEUED_PER_KEY и более разных источников. От такого защищает не этот
      // файл, а стойкость самого пароля (16 символов для admin, см. auth.js) и
      // инфраструктурные меры (rate limit на прокси) — сознательно вне этого диффа.
      const ok = user
        ? await verifyOrFake(emailKey, req.ip, () => verifyPassword(password, user.password_hash))
        : await fakeVerifyDelay().then(() => false)
      if (!user || !ok) {
        // Счётчик уже увеличен выше, при входе в обработчик — повторно не считаем.
        return reply.code(401).send({ error: 'invalid_credentials' })
      }
      loginSucceeded(emailKey, { durable: true })
      setSession(reply, user)
      await recordLogin(db, user, req, now)
      return { id: user.id, name: user.name, email: user.email, role: user.role }
    } finally {
      releaseLoginRequest()
    }
  })

  app.post('/api/auth/logout', async (req, reply) => {
    reply.clearCookie(COOKIE, { path: '/' })
    return { ok: true }
  })

  app.get('/api/auth/me', async (req, reply) => {
    const user = await getUser(req)
    if (!user) return reply.code(401).send({ error: 'unauthorized' })
    return { id: user.id, name: user.name, email: user.email, role: user.role }
  })

  // ---------- generic CRUD ----------
  const ENTITIES = {
    contacts: {
      fields: ['name', 'company', 'phone', 'email', 'messenger', 'note', 'source', 'suspicious', 'archived', 'project_id', 'email_opt_out', 'no_contact'],
      required: ['name'],
    },
    deals: { fields: ['contact_id', 'title', 'stage', 'amount', 'note', 'project_id', 'plan', 'invoice_channel', 'invoice_contact', 'channel'], required: ['contact_id', 'title'] },
    tasks: { fields: ['title', 'contact_id', 'deal_id', 'due_date', 'done'], required: ['title'] },
    // winback — запись серии «вернуть клиента» (ADR-036): срок хранения не продлевает.
    interactions: { fields: ['contact_id', 'deal_id', 'type', 'note', 'happened_at', 'winback'], required: ['contact_id'] },
  }

  // Проект есть только у сущностей-носителей заявки; задачи и взаимодействия
  // наследуют его через контакт — иначе появился бы второй источник правды.
  const PROJECT_SCOPED = new Set(['contacts', 'deals'])

  const LOST_STAGE = 'Проиграно'

  /**
   * Воронка возврата: сделка ушла в «Проиграно» — заводим серию задач-напоминаний
   * на 2 месяца. Отказ сегодня не значит отказ навсегда, но без напоминаний о таких
   * клиентах просто забывают.
   * Повторно серию не создаём: если активная уже есть, значит сделку уже отказывали.
   */
  /** `parentTx` (необязательный, как у audit()/eraseContact) — работать внутри уже
   * открытой транзакции. Вложенных транзакций адаптер не поддерживает, поэтому свою
   * НЕ открываем, когда её нам передали. Проверка «активная серия уже есть» обязана
   * идти по тому же соединению, что и вставка, иначе она читает чужой снимок. */
  async function startWinback(dealId, userId, reason = '', parentTx = null) {
    const run = async (q) => {
      const deal = await q.prepare('SELECT contact_id FROM deals WHERE id = ?').get(dealId)
      if (!deal) return null
      // Отметка «просил не связываться» и запись о согласии (ADR-038) — до всего остального: при них серии нет никогда.
      const blocked = await winbackBlock(q, deal.contact_id)
      if (blocked) return { blocked }
      const active = await q.prepare("SELECT id FROM winback_sequences WHERE deal_id = ? AND status = 'active'").get(dealId)
      if (active) return { seqId: active.id }

      const ts = now()
      const seqRes = await q
        .prepare('INSERT INTO winback_sequences (deal_id, contact_id, reason, started_at, created_by) VALUES (?, ?, ?, ?, ?) RETURNING id')
        .run(dealId, deal.contact_id, trim(reason, 500), ts, userId ?? null)
      const seqId = seqRes.lastInsertRowid
      const insert = q.prepare(
        'INSERT INTO tasks (title, contact_id, deal_id, due_date, winback_sequence_id, created_at, updated_at, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
      )
      for (const step of WINBACK_STEPS) {
        await insert.run(step.title, deal.contact_id, dealId, mskToday(step.days), seqId, ts, ts, userId ?? null)
      }
      return { seqId }
    }
    return parentTx ? run(parentTx) : withMutation(run)
  }

  /**
   * Сделку вернули из «Проиграно» в работу — незакрытые напоминания больше не нужны.
   * Выполненные задачи не трогаем: это уже история работы с клиентом.
   */
  async function cancelWinback(dealId, parentTx = null) {
    const run = async (q) => {
      // Список активных серий читается ТЕМ ЖЕ соединением, что и удаление: раньше
      // он брался снаружи транзакции и мог не увидеть серию, созданную параллельным
      // запросом, — тогда отмена «ничего не нашла», а серия оставалась жить.
      const active = await q.prepare("SELECT id FROM winback_sequences WHERE deal_id = ? AND status = 'active'").all(dealId)
      let removed = 0
      for (const seq of active) {
        const del = await q.prepare('DELETE FROM tasks WHERE winback_sequence_id = ? AND done = 0').run(seq.id)
        removed += del.changes
        await q.prepare("UPDATE winback_sequences SET status = 'cancelled', finished_at = ? WHERE id = ?").run(now(), seq.id)
      }
      return removed
    }
    return parentTx ? run(parentTx) : withMutation(run)
  }

  /**
   * Можно ли заводить серию «вернуть клиента» по карточке (ADR-038, задание сайта 2026-12-16):
   * - 'no_contact' — на карточке отметка «просил не связываться» (отзыв согласия в части уточнений, ч. 2 ст. 9 и ч. 5 ст. 21
   *   152-ФЗ); пока она стоит — ни по одной сделке клиента;
   * - 'no_consent' — нет записи о согласии с заявки: строки consents с accepted_at и пустым provider (форма сайта или чат;
   *   provider — согласие на привязку Яндекс ID / VK ID, к заявке оно не относится). Решение владельца 16.12: серия — только
   *   по карточкам, где согласие записано;
   * - null — можно.
   */
  async function winbackBlock(q, contactId) {
    const c = await q.prepare('SELECT no_contact FROM contacts WHERE id = ?').get(contactId)
    if (!c) return 'no_consent'
    if (Number(c.no_contact)) return 'no_contact'
    const consent = await q.prepare("SELECT 1 AS ok FROM consents WHERE contact_id = ? AND accepted_at IS NOT NULL AND provider = '' LIMIT 1").get(contactId)
    return consent ? null : 'no_consent'
  }

  const WINBACK_BLOCK_TEXT = {
    no_contact: 'клиент просил не связываться',
    no_consent: 'согласия на обработку нет — уточнять нельзя',
  }

  /**
   * Удаление строки сделки со всем, что держится за неё (сотрудником и повтор после восстановления базы, ADR-038): серии
   * возврата (внешний ключ), фото заявки (очередь удаления объектов S3), окно фото; задачи, история и согласия остаются у
   * карточки — рвётся только ссылка на сделку.
   */
  async function purgeDealRows(tx, id) {
    // Серии возврата ссылаются на сделку внешним ключом — без этой уборки удаление сделки упало бы на FOREIGN KEY.
    await tx.prepare('DELETE FROM tasks WHERE winback_sequence_id IN (SELECT id FROM winback_sequences WHERE deal_id = ?)').run(id)
    await tx.prepare('DELETE FROM winback_sequences WHERE deal_id = ?').run(id)
    // Фото этой заявки уходят вместе с ней (ADR-022: «удаляются вместе с заявкой»).
    await queuePhotoDeletion(tx, { dealId: id }, now())
    await tx.prepare('DELETE FROM lead_intake WHERE deal_id = ?').run(id)
    await tx.prepare('UPDATE tasks SET deal_id = NULL WHERE deal_id = ?').run(id)
    // История по контакту сохраняется («Действия по контакту сохранятся» в окне подтверждения) — только рвём ссылку. Без
    // этого сделка с записью о повторной заявке (interactions.deal_id) не удалялась: 500 по внешнему ключу
    // interactions_deal_id_fkey (найдено при проверке удаления фото на настоящем Postgres).
    await tx.prepare('UPDATE interactions SET deal_id = NULL WHERE deal_id = ?').run(id)
    // Согласие живёт независимо от сделки (contact_id — основная связь) — только рвём ставшую невалидной ссылку.
    await tx.prepare('UPDATE consents SET deal_id = NULL WHERE deal_id = ?').run(id)
    await tx.prepare('DELETE FROM deals WHERE id = ?').run(id)
  }

  /** Остановить все активные серии клиента (по всем его сделкам): открытые задачи удаляются, выполненные остаются историей. */
  async function stopContactWinback(q, contactId, status = 'declined') {
    const active = await q.prepare("SELECT id FROM winback_sequences WHERE contact_id = ? AND status = 'active' ORDER BY id FOR UPDATE").all(contactId)
    let removed = 0
    const ts = now()
    for (const seq of active) {
      removed += (await q.prepare('DELETE FROM tasks WHERE winback_sequence_id = ? AND done = 0').run(seq.id)).changes
      await q.prepare('UPDATE winback_sequences SET status = ?, finished_at = ? WHERE id = ?').run(status, ts, seq.id)
    }
    return removed
  }

  /**
   * Поставить отметку «просил не связываться» (ADR-038): отметка в диалоге «Проиграно», кнопка «Не актуально / просил не
   * связываться» в задаче серии. Заодно останавливает серии по другим сделкам клиента. Журнал — с номером карточки седьмым
   * аргументом (ADR-034), только если отметка действительно поставлена сейчас.
   */
  async function setNoContact(tx, req, contactId, why) {
    if (!contactId) return 0
    const res = await tx.prepare('UPDATE contacts SET no_contact = 1, updated_at = ? WHERE id = ? AND no_contact = 0').run(now(), contactId)
    const removed = await stopContactWinback(tx, contactId)
    if (res.changes) await audit(req, 'no_contact_set', 'contacts', contactId, `отметка «просил не связываться»: ${why}${removed ? `; снято задач других серий: ${removed}` : ''}`, tx, contactId)
    return removed
  }

  // Кеш origins проектов в памяти — /api/leads и /api/pd-requests, ЕДИНСТВЕННЫЕ
  // неаутентифицированные ручки, дёргают эту проверку на КАЖДЫЙ запрос с обоих
  // публичных сайтов. Раньше здесь был живой SELECT на каждый вызов — если БД хоть
  // немного споткнётся именно на OPTIONS-preflight (app.options ниже), промис
  // leadOriginAllowed падает необработанным, общий обработчик ошибок отдаёт голый
  // 500 БЕЗ единого CORS-заголовка — браузер показывает это как «blocked by CORS
  // policy», хотя причина не в CORS вовсе. Найдено боевой сквозной проверкой
  // (форма на nevarium-lab.ru → CRM): реальные заявки терялись молча, сайт при этом
  // показывал «Заявка отправлена!» — сайт не проверяет исход fetch, это отдельный
  // баг в другом репозитории, отсюда не чинится. Origins проектов меняются почти
  // никогда — кеш с периодическим обновлением убирает БД с этого горячего пути
  // совсем, а не просто прячет сбой за try/catch.
  let projectsOriginCache = []
  async function refreshProjectsOriginCache() {
    try {
      // Без условия на origins: проект стенда (INTAKE_ALLOWED_ORIGINS=…=slug) ищется по slug, даже если домены у него не заданы.
      projectsOriginCache = await db.prepare('SELECT id, slug, display_name, origins FROM projects WHERE archived = 0').all()
    } catch (err) {
      // Транзиентный сбой БД не должен затирать последний РАБОЧИЙ кеш — оставляем
      // прежний список как есть, следующий тик (или явный вызов) попробует снова.
      app.log?.warn?.(`projects: не удалось обновить кеш origins: ${err}`)
    }
  }
  await refreshProjectsOriginCache()
  // Опечатка в slug у домена стенда не роняет запуск (проекты в базе, не в коде), но заявки со стенда ушли бы в проект по умолчанию — предупреждаем.
  for (const a of intake.closed ? intake.allowed : []) {
    if (a.project && !projectsOriginCache.some((p) => p.slug === a.project)) app.log?.warn?.({ origin: a.origin, project: a.project }, 'INTAKE_ALLOWED_ORIGINS: проект не найден, заявки с этого адреса уйдут в проект по умолчанию')
  }
  const projectsCacheTimer = setInterval(refreshProjectsOriginCache, 60_000)
  projectsCacheTimer.unref?.()
  app.addHook('onClose', (_i, done) => {
    clearInterval(projectsCacheTimer)
    done()
  })
  // Только для тестов: прод меняет origins почти никогда, 60с задержки достаточно —
  // но тесты правят projects.origins напрямую в БД и ждать тик недопустимо долго.
  app.decorate('refreshProjectsOriginCache', refreshProjectsOriginCache)

  /** Проект по origin сайта (см. колонку projects.origins) — из кеша, без БД на горячем пути. */
  function projectByOrigin(origin) {
    const o = trim(origin, 200).toLowerCase().replace(/\/+$/, '')
    if (!o) return null
    // Домен стенда из INTAKE_ALLOWED_ORIGINS (только в закрытом режиме) с указанным проектом.
    const stand = intake.originEntry(o)
    const standProject = stand?.project ? projectsOriginCache.find((p) => p.slug === stand.project) : null
    if (standProject) return standProject
    return (
      projectsOriginCache.find((p) =>
        p.origins
          .toLowerCase()
          .split(',')
          .map((s) => s.trim().replace(/\/+$/, ''))
          .filter(Boolean)
          .includes(o)
      ) || null
    )
  }

  /**
   * Проект по slug («nevarium1») или числовому id.
   * null — фильтр не запрошен; undefined — запрошен несуществующий проект (→ 400).
   */
  async function resolveProjectId(value) {
    const raw = trim(value, 100)
    if (!raw || raw === 'all') return null
    const asId = Number(raw)
    const row =
      Number.isInteger(asId) && asId > 0
        ? await db.prepare('SELECT id FROM projects WHERE id = ?').get(asId)
        : await db.prepare('SELECT id FROM projects WHERE slug = ?').get(raw)
    return row ? row.id : undefined
  }

  function pick(body, spec) {
    const out = {}
    for (const f of spec.fields) {
      if (body[f] === undefined) continue
      out[f] = typeof body[f] === 'string' ? trim(body[f], 2000) : body[f]
    }
    return out
  }

  /** Тариф и счёт сделки при ручной правке: только коды из списка (src/shared/lead-fields.js). Мутирует data. */
  function dealLeadFieldsError(data) {
    // Канал (ADR-027) — только код из списка или пусто («не указан»): сотрудник правит источник, например «пришёл по рекомендации».
    if (data.channel !== undefined && data.channel !== null && data.channel !== '' && !CHANNEL_CODES.includes(data.channel)) return 'bad_channel'
    if (data.plan !== undefined && data.plan !== null && data.plan !== '' && !LEAD_PLANS.includes(data.plan)) return 'bad_plan'
    if (data.invoice_channel !== undefined && data.invoice_channel !== null && data.invoice_channel !== '' && !INVOICE_CHANNELS.includes(data.invoice_channel)) return 'bad_invoice_channel'
    if (data.invoice_contact !== undefined) {
      data.invoice_contact = trim(data.invoice_contact, INVOICE_CONTACT_MAX)
      if (data.invoice_channel === 'email') data.invoice_contact = data.invoice_contact.toLowerCase()
    }
    return null
  }

  for (const [name, spec] of Object.entries(ENTITIES)) {
    app.get(`/api/crm/${name}`, async (req, reply) => {
      const q = trim(req.query?.q, 100).toLowerCase()
      const projectId = await resolveProjectId(req.query?.project)
      if (projectId === undefined) return reply.code(400).send({ error: 'unknown_project' })
      const scoped = projectId !== null && PROJECT_SCOPED.has(name)
      let rows = await db
        .prepare(
          `SELECT * FROM ${name} ${scoped ? 'WHERE project_id = ?' : ''} ORDER BY updated_at DESC LIMIT ${LIST_SCAN_LIMIT}`
        )
        .all(...(scoped ? [projectId] : []))
      if (q && name === 'contacts')
        rows = rows.filter((r) => [r.name, r.company, r.phone, r.email, r.messenger].join(' ').toLowerCase().includes(q))
      return { items: rows.slice(0, LIST_PAGE_SIZE), total: rows.length }
    })

    app.post(`/api/crm/${name}`, async (req, reply) => {
      const data = pick(req.body ?? {}, spec)
      for (const f of spec.required) if (!data[f]) return reply.code(400).send({ error: `field_required`, field: f })
      if (name === 'deals' && data.stage && !STAGES.includes(data.stage)) return reply.code(400).send({ error: 'bad_stage' })
      if (name === 'deals') {
        const bad = dealLeadFieldsError(data)
        if (bad) return reply.code(400).send({ error: bad })
      }
      if (PROJECT_SCOPED.has(name) && data.project_id !== undefined) {
        const pid = await resolveProjectId(data.project_id)
        if (!pid) return reply.code(400).send({ error: 'bad_project' })
        data.project_id = pid
      }
      if (name === 'interactions') data.happened_at = data.happened_at || now()
      if (name === 'interactions' && data.winback !== undefined) data.winback = data.winback ? 1 : 0
      if (name === 'contacts' && data.no_contact !== undefined) data.no_contact = Number(data.no_contact) ? 1 : 0
      const ts = now()

      // Создание — тоже под барьером обслуживания и одной транзакцией (найдено
      // независимым ревью). Оба чтения ниже определяют, ЧТО будет записано:
      // наследование проекта берётся у контакта, а предупреждение о дубле — по
      // существующим карточкам. Через пул они читались до барьера, и во время
      // восстановления дампа сделка привязывалась бы к контакту №N, каким тот был
      // ДО restore, тогда как после restore под этим номером уже другой человек.
      let duplicateOf = null
      let created = null
      try {
        await withMutation(async (tx) => {
          if (name === 'deals' && data.project_id === undefined) {
            // сделка наследует проект своего контакта — чтобы они не разъехались
            const owner = await tx.prepare('SELECT project_id FROM contacts WHERE id = ?').get(data.contact_id)
            if (owner) data.project_id = owner.project_id
          }
          // предупреждение о дубликате контакта по телефону/email
          if (name === 'contacts' && (data.phone || data.email)) {
            const dup = await tx
              .prepare("SELECT id, name FROM contacts WHERE archived = 0 AND ((phone != '' AND phone = ?) OR (email != '' AND email = ?)) LIMIT 1")
              .get(data.phone ?? '', data.email ?? '')
            if (dup) duplicateOf = dup
          }
          const cols = Object.keys(data)
          const stmt = tx.prepare(
            `INSERT INTO ${name} (${cols.join(',')}, created_at, updated_at, created_by) VALUES (${cols.map(() => '?').join(',')}, ?, ?, ?) RETURNING id`
          )
          let info
          try {
            info = await stmt.run(...cols.map((c) => data[c]), ts, ts, req.user.id)
          } catch (err) {
            // Ссылка на несуществующую строку — ошибка запроса, а не сбой. Но вернуть
            // отсюда 400 нельзя: упавший оператор уже перевёл транзакцию в состояние
            // отказа, и её COMMIT выполнился бы как ROLLBACK (страж в withTransaction
            // это заметит и бросит своё). Поэтому бросаем сигнал и ловим снаружи —
            // транзакция честно откатывается, а ответ остаётся прежним.
            if (String(err).includes('foreign key') || err.code === '23503') {
              const bad = new Error('bad_reference')
              bad.badReference = true
              throw bad
            }
            throw err
          }
          await audit(req, 'create', name, info.lastInsertRowid, '', tx, name === 'contacts' ? info.lastInsertRowid : (data.contact_id ?? null))
          created = await tx.prepare(`SELECT * FROM ${name} WHERE id = ?`).get(info.lastInsertRowid)
        })
      } catch (err) {
        if (err.badReference) return reply.code(400).send({ error: 'bad_reference' })
        throw err
      }
      return { item: created, duplicateOf }
    })

    app.patch(`/api/crm/${name}/:id`, async (req, reply) => {
      const id = Number(req.params.id)
      if (!Number.isInteger(id)) return reply.code(400).send({ error: 'bad_id' })
      const expected = req.body?.expectedUpdatedAt
      const data = pick(req.body ?? {}, spec)
      if (name === 'deals' && data.stage && !STAGES.includes(data.stage)) return reply.code(400).send({ error: 'bad_stage' })
      if (name === 'deals') {
        const bad = dealLeadFieldsError(data)
        if (bad) return reply.code(400).send({ error: bad })
      }
      if (PROJECT_SCOPED.has(name) && data.project_id !== undefined) {
        const pid = await resolveProjectId(data.project_id)
        if (!pid) return reply.code(400).send({ error: 'bad_project' })
        data.project_id = pid
      }
      if (name === 'tasks' && data.done !== undefined) data.done_at = data.done ? now() : null
      if (name === 'interactions' && data.winback !== undefined) data.winback = data.winback ? 1 : 0
      if (name === 'contacts' && data.no_contact !== undefined) data.no_contact = Number(data.no_contact) ? 1 : 0
      const cols = Object.keys(data)

      // Ожидаемая версия — в само условие UPDATE, а не только в отдельную проверку.
      // Между SELECT и UPDATE есть await (сетевой round-trip к Postgres), и в это
      // окно вклинивается второй PATCH: оба читали одну версию, оба проходили
      // проверку, оба отвечали 200 — и второй молча затирал правку первого, ровно
      // то, от чего expectedUpdatedAt и заведён. В SQLite окна не было: SELECT и
      // UPDATE выполнялись синхронно, подряд, без точки переключения.
      //
      // Остаточная узость (не закрыта здесь сознательно): updated_at — ISO с
      // миллисекундами, и два изменения одной строки внутри ОДНОЙ миллисекунды
      // дают одинаковую версию, которую этот механизм не различит. Полное
      // лечение — монотонная колонка ревизии, а это миграция схемы плюс правки
      // дампа/импорта/фронта; отдельное решение, не побочный эффект этой правки.
      const guard = expected ? ' AND updated_at = @expectedUpdatedAt' : ''
      const applyUpdate = (q, extra = {}) =>
        q.prepare(
          `UPDATE ${name} SET ${[...cols, ...Object.keys(extra)].map((c) => `${c} = @${c}`).join(', ')}, updated_at = @updated_at WHERE id = @id${guard}`
        ).run({ ...data, ...extra, updated_at: now(), id, ...(expected ? { expectedUpdatedAt: expected } : {}) })

      // ВЕСЬ обработчик — одна транзакция, и строка читается ПОД FOR UPDATE. Это не
      // только про потерю правок: так чтение и запись оказываются по одну сторону от
      // блокировок восстановления (независимая проверка, третий раунд). Импорт дампа
      // берёт EXCLUSIVE на таблицы, но EXCLUSIVE намеренно ПУСКАЕТ обычные SELECT —
      // значит PATCH мог прочитать строку ДО восстановления, подождать на UPDATE и
      // записать уже в ВОССТАНОВЛЕННУЮ строку с тем же id, то есть, возможно, в
      // совсем другую сущность. `SELECT ... FOR UPDATE` требует ROW SHARE, а он с
      // EXCLUSIVE конфликтует: теперь запрос ждёт ещё ДО чтения и продолжает работу
      // с теми данными, которые реально есть после восстановления.
      let winback = null
      let conflict = false
      let current = null
      let notFound = false
      let unchanged = null
      await withMutation(async (tx) => {
        const locked = await tx.prepare(`SELECT * FROM ${name} WHERE id = ? FOR UPDATE`).get(id)
        if (!locked) { notFound = true; return }
        // Быстрый отказ по прочитанной (уже заблокированной) строке — дешевле, чем
        // выполнять UPDATE, и сразу отдаёт актуальную запись фронту.
        if (expected && expected !== locked.updated_at) { conflict = true; current = locked; return }
        if (!cols.length) { unchanged = locked; return }

        if (name === 'deals' && data.stage) {
          // Смена стадии тянет за собой воронку возврата, и решение о ней принимается
          // по СТАРОЙ стадии. Пока UPDATE и воронка шли разными транзакциями, это
          // разъезжалось (независимая проверка, второй раунд): T1 переводит
          // «Новый»→«Проиграно» и ещё не успел завести серию; T2 с законной версией
          // переводит «Проиграно»→«Переговоры», видит старую стадию, вызывает отмену —
          // и не находит ничего, потому что серии ещё нет; затем T1 её создаёт. Итог:
          // сделка снова в работе, а напоминания «клиент ушёл» на ней висят, и оба
          // запроса честно ответили 200.
          //
          // Только при РЕАЛЬНОЙ смене стадии — иначе повторный PATCH тем же значением
          // (форма редактирования всегда шлёт текущую стадию, даже правя только заметку)
          // переставлял бы дату закрытия на сейчас, стирая настоящую дату.
          const changed = data.stage !== locked.stage
          const extra = changed ? { closed_at: TERMINAL_STAGES.includes(data.stage) ? now() : null } : {}
          const res = await applyUpdate(tx, extra)
          if (expected && res.changes !== 1) { conflict = true; return }
          await audit(req, 'update', name, id, undefined, tx, name === 'contacts' ? id : (data.contact_id ?? locked.contact_id ?? null))
          if (!changed) return
          if (data.stage === LOST_STAGE) {
            // «Клиент сказал, что задача не актуальна, или просил не связываться» (задание сайта 2026-12-15) — серию не
            // заводим: уточнять уже нечего, а звонить после такого ответа — против воли клиента.
            // Отметка ставится и на карточку (ADR-038): серия не запустится и по другим сделкам клиента, пока он сам не
            // оставит новую заявку или сотрудник не снимет отметку по его просьбе.
            const contactId = data.contact_id ?? locked.contact_id ?? null
            if (req.body?.noContact === true) {
              await audit(req, 'winback_skip', 'deals', id, 'серия «вернуть клиента» не запущена: задача не актуальна или клиент просил не связываться', tx, contactId)
              await setNoContact(tx, req, contactId, 'отмечено в диалоге «Проиграно»')
              winback = { skipped: true, reason: 'no_contact' }
            } else {
              const res = await startWinback(id, req.user.id, req.body?.lostReason, tx)
              if (res?.blocked) {
                await audit(req, 'winback_skip', 'deals', id, `серия «вернуть клиента» не запущена: ${WINBACK_BLOCK_TEXT[res.blocked]}`, tx, contactId)
                winback = { skipped: true, reason: res.blocked }
              } else if (res?.seqId) winback = { started: true, tasks: WINBACK_STEPS.length }
            }
          } else if (locked.stage === LOST_STAGE) {
            const removed = await cancelWinback(id, tx)
            if (removed) winback = { cancelled: true, tasks: removed }
          }
        } else {
          const res = await applyUpdate(tx)
          if (expected && res.changes !== 1) { conflict = true; return }
          await audit(req, 'update', name, id, undefined, tx, name === 'contacts' ? id : (data.contact_id ?? locked.contact_id ?? null))
          // Отметку «просил не связываться» сотрудник ставит или снимает в карточке (ADR-038) — отдельной записью журнала:
          // снятие допустимо только по просьбе клиента, и это должно быть видно.
          if (name === 'contacts' && data.no_contact !== undefined && data.no_contact !== Number(locked.no_contact ?? 0)) {
            if (data.no_contact) {
              const removed = await stopContactWinback(tx, id)
              await audit(req, 'no_contact_set', 'contacts', id, `отметка «просил не связываться» поставлена сотрудником${removed ? `; снято задач серии: ${removed}` : ''}`, tx, id)
            } else {
              await audit(req, 'no_contact_cleared', 'contacts', id, 'отметка «просил не связываться» снята сотрудником по просьбе клиента', tx, id)
            }
          }
        }
      })
      if (notFound) return reply.code(404).send({ error: 'not_found' })
      if (unchanged) return { item: unchanged }
      if (conflict) {
        // Кто-то успел записать между нашим чтением и нашей записью. Для фронта это
        // тот же случай, что и устаревшая версия в теле запроса, — различать незачем.
        const fresh = current ?? (await db.prepare(`SELECT * FROM ${name} WHERE id = ?`).get(id))
        return reply.code(409).send({ error: 'conflict', current: fresh })
      }
      return { item: await db.prepare(`SELECT * FROM ${name} WHERE id = ?`).get(id), winback }
    })

    app.delete(`/api/crm/${name}/:id`, async (req, reply) => {
      const id = Number(req.params.id)
      if (!Number.isInteger(id)) return reply.code(400).send({ error: 'bad_id' })
      // Проверка «есть ли сделки» переехала ВНУТРЬ транзакции (независимая проверка,
      // четвёртый раунд). Снаружи она читала до барьера обслуживания: во время
      // восстановления дампа ответ относился бы к ДОРЕСТОРНЫМ данным, а удаление
      // потом отработало бы по восстановленной строке с тем же id — то есть по
      // другому человеку. Заодно исчезает окно, в котором сделку успевают завести
      // между проверкой и удалением.
      let hasDeals = false
      // Чья карточка — для записи журнала (ADR-034): у сделки, задачи и взаимодействия — их контакт, читаем до удаления.
      let auditContactId = null
      // Сделку журнал записывает внутри транзакции, вместе с актом (ADR-038).
      let audited = false
      // Вся цепочка удаления — ОДНОЙ транзакцией (независимая проверка, раунд 26):
      // раньше это были отдельные db.prepare().run() подряд — сбой посреди (диск,
      // прерывание процесса) мог оставить контакт удалённым, а его consents — нет
      // (или наоборот), то есть ровно ту частичную запись, от которой транзакции
      // в этом файле обычно и защищают.
      await withMutation(async (tx) => {
        if (name === 'contacts') {
          const deals = (await tx.prepare('SELECT COUNT(*) c FROM deals WHERE contact_id = ?').get(id)).c
          if (Number(deals) > 0) { hasDeals = true; return }
          // Удаление карточки сотрудником (спам, тест, ошибка) — тоже уничтожение ПДн: тем же путём, что по требованию и по
          // сроку (ADR-035), и тоже с актом — суточным, причина «не нужны для целей обработки» (ADR-036, решение владельца
          // 2026-12-14). Номер карточки в журнале стирается там же (ADR-034); запись журнала пишет eraseContact.
          await eraseContact(id, req, tx, { reason: 'staff', detail: 'удаление карточки сотрудником' })
          return
        }
        if (name !== 'contacts') auditContactId = (await tx.prepare(`SELECT contact_id FROM ${name} WHERE id = ?`).get(id))?.contact_id ?? null
        if (name === 'deals') {
          // Удаление сделки сотрудником — уничтожение ПДн (ADR-038, решение владельца 2026-12-16): со сделкой уходят текст первой
          // заявки, тариф, контакт для счёта, сумма, источник и фото заявки (с координатами). Суточный акт, причина deal_staff;
          // демо-сделки — без акта (это не данные клиента). Читаем ДО удаления: дата сделки и карточки для сверки после
          // восстановления базы (replayErasures), было ли фото.
          const deal = await tx.prepare('SELECT id, contact_id, created_at, demo FROM deals WHERE id = ? FOR UPDATE').get(id)
          if (deal && !Number(deal.demo)) {
            const ts = now()
            const photos = Number((await tx.prepare('SELECT COUNT(*) AS n FROM lead_photos WHERE deal_id = ?').get(id))?.n ?? 0)
            const owner = deal.contact_id ? await tx.prepare('SELECT created_at FROM contacts WHERE id = ?').get(deal.contact_id) : null
            const categories = dealCategories({ photos })
            const actId = await recordDestruction(tx, {
              reason: 'deal_staff', actDate: mskToday(), ts, performer: performerOf(req), categories,
              systems: photos ? [SYSTEM_CRM, SYSTEM_S3] : [SYSTEM_CRM],
              item: { kind: 'deal', id: Number(deal.id), created_at: deal.created_at, contact_id: deal.contact_id ?? null,
                contact_created_at: owner?.created_at ?? null, erased_at: ts, categories },
            })
            const text = `удаление сделки сотрудником; акт № ${actId}`
            const entry = await audit(req, 'delete', 'deals', id, text, tx, deal.contact_id ?? null)
            await appendActLog(tx, actId, actLogEntry(req, 'удаление сделки', `сделка № ${deal.id}${photos ? `, фото заявки: ${photos}` : ''}; акт № ${actId}`, entry?.at || ts), ts)
            audited = true
          }
          await purgeDealRows(tx, id)
          return
        }
        await tx.prepare(`DELETE FROM ${name} WHERE id = ?`).run(id)
      })
      if (hasDeals) return reply.code(409).send({ error: 'has_deals', hint: 'архивируйте контакт' })
      // Удалённая карточка — запись без её номера (ADR-034) пишет eraseContact в своей транзакции, вместе с актом.
      if (name !== 'contacts' && !audited) await audit(req, 'delete', name, id, '', db, auditContactId)
      return { ok: true }
    })
  }

  // Задача серии «вернуть клиента»: клиент ответил, что задача не актуальна или просил не связываться (задание сайта
  // 2026-12-15). Эта задача закрывается как выполненная (уточнение состоялось), остальные открытые задачи серии удаляются,
  // серия — 'declined'. Повторно серию по этой сделке не запустит ничто, кроме нового перевода в «Проиграно».
  app.post('/api/crm/tasks/:id/winback-decline', async (req, reply) => {
    const id = Number(req.params.id)
    if (!Number.isInteger(id)) return reply.code(400).send({ error: 'bad_id' })
    let out = null
    await withMutation(async (tx) => {
      const t = await tx.prepare('SELECT id, contact_id, done, winback_sequence_id FROM tasks WHERE id = ? FOR UPDATE').get(id)
      if (!t) { out = { code: 404, body: { error: 'not_found' } }; return }
      if (!t.winback_sequence_id) { out = { code: 400, body: { error: 'not_winback' } }; return }
      const seq = await tx.prepare('SELECT id, status FROM winback_sequences WHERE id = ? FOR UPDATE').get(t.winback_sequence_id)
      if (!seq || seq.status !== 'active') { out = { code: 409, body: { error: 'not_active' } }; return }
      const ts = now()
      if (!Number(t.done)) await tx.prepare('UPDATE tasks SET done = 1, done_at = ?, updated_at = ? WHERE id = ?').run(ts, ts, t.id)
      const del = await tx.prepare('DELETE FROM tasks WHERE winback_sequence_id = ? AND done = 0 AND id <> ?').run(seq.id, t.id)
      await tx.prepare("UPDATE winback_sequences SET status = 'declined', finished_at = ? WHERE id = ?").run(ts, seq.id)
      await audit(req, 'winback_decline', 'tasks', t.id, `серия «вернуть клиента» остановлена: задача не актуальна или клиент просил не связываться; снято задач: ${del.changes}`, tx, t.contact_id ?? null)
      // Отметка на карточке (ADR-038): серия не запустится снова — ни по этой сделке, ни по другим сделкам клиента.
      const other = await setNoContact(tx, req, t.contact_id, 'кнопка «Не актуально / просил не связываться» в задаче серии')
      out = { code: 200, body: { ok: true, removed: del.changes + other } }
    })
    return reply.code(out.code).send(out.body)
  })

  // Диалог «Проиграно» заранее показывает, будет ли серия (ADR-038): «клиент просил не связываться» или «согласия на обработку
  // нет — уточнять нельзя». Только чтение; окончательно решает startWinback в той же транзакции, что и смена стадии.
  app.get('/api/crm/deals/:id/winback-check', async (req, reply) => {
    const id = Number(req.params.id)
    if (!Number.isInteger(id)) return reply.code(400).send({ error: 'bad_id' })
    const deal = await db.prepare('SELECT contact_id FROM deals WHERE id = ?').get(id)
    if (!deal) return reply.code(404).send({ error: 'not_found' })
    const reason = await winbackBlock(db, deal.contact_id)
    return { allowed: !reason, reason, text: reason ? WINBACK_BLOCK_TEXT[reason] : '' }
  })

  app.get('/api/crm/contacts/:id', async (req, reply) => {
    const id = Number(req.params.id)
    if (!Number.isInteger(id)) return reply.code(400).send({ error: 'bad_id' })
    const contact = await db.prepare('SELECT * FROM contacts WHERE id = ?').get(id)
    if (!contact) return reply.code(404).send({ error: 'not_found' })
    // Три запроса независимы — Promise.all, а не последовательные await: с pg
    // каждый await это сетевой round-trip (у better-sqlite3 они были бесплатны),
    // и подряд они складывались бы в тройную задержку открытия карточки. Тот же
    // приём, что уже применён к дашборду ниже.
    const [deals, tasks, interactions] = await Promise.all([
      db.prepare('SELECT * FROM deals WHERE contact_id = ? ORDER BY updated_at DESC').all(id),
      db.prepare('SELECT * FROM tasks WHERE contact_id = ? ORDER BY done, due_date').all(id),
      db.prepare('SELECT * FROM interactions WHERE contact_id = ? ORDER BY happened_at DESC LIMIT 200').all(id),
    ])
    return { contact, deals, tasks, interactions }
  })

  // ---------- проекты ----------
  // Только чтение: проекты заводятся миграцией. Удаление через API не даём —
  // осиротевшие контакты выпали бы из отфильтрованного инбокса.
  app.get('/api/crm/projects', async () => ({
    items: await db.prepare('SELECT id, slug, display_name, archived FROM projects WHERE archived = 0 ORDER BY id').all(),
  }))

  // ---------- dashboard (агрегаты, время МСК) ----------
  // Фильтр по проекту прошивается во все запросы. У задач и взаимодействий своего
  // project_id нет — он берётся через контакт (ADR-005). Задачи без контакта —
  // общие: показываем их в любом проекте, потому что пропущенная задача хуже
  // лишней строки в списке.
  const STATS_DAYS = 30
  // Сколько дней тишины по сделке считаем «остыванием». Дни календарные, не рабочие:
  // клиенту, написавшему в пятницу, наши выходные безразличны — к утру понедельника
  // он уже три дня без ответа.
  const COOLING_DAYS = 3

  app.get('/api/crm/dashboard', async (req, reply) => {
    // _now: только для тестов границы суток МСК; в проде игнорируется
    const nowMs = Number(req.query?._now) || Date.now()
    const today = mskToday(0, nowMs)
    const pid = await resolveProjectId(req.query?.project)
    if (pid === undefined) return reply.code(400).send({ error: 'unknown_project' })
    const pf = (sql) => (pid ? sql : '') // фрагмент включается только при фильтре
    const arg = pid ? [pid] : []
    const since = new Date(nowMs - STATS_DAYS * 864e5).toISOString()
    const coolingBefore = new Date(nowMs - COOLING_DAYS * 864e5).toISOString()

    const termMarks = TERMINAL_STAGES.map(() => '?').join(',')
    // Независимые запросы — параллельно (Promise.all), не последовательно: ни один
    // не зависит от результата другого, а сетевой round-trip к pg не бесплатен —
    // 10 запросов подряд ждать было бы вдесятеро дольше, чем дождаться их разом.
    const [open, closed, inbox, tasksToday, cooling, activity, contactsCount, dealsCount, overdueCount, byProject, bySource, totals] = await Promise.all([
      db
        // SUM(amount IS NULL) полагался на неявное bool→int SQLite — Postgres так не
        // умеет (SUM принимает только числовые типы, boolean не приводится сама).
        // Явный ::int делает то же самое портируемо.
        // NOT (stage IN (...)), не `stage NOT IN (...)`: семантически то же самое, но
        // обходит баг pg-mem (используется в тестах) — `NOT IN` на ИНДЕКСИРОВАННОЙ
        // текстовой колонке (idx_deals_stage, schema.sql) падает у него с внутренней
        // ошибкой в BIndex.nin (не баг реального Postgres, там оба варианта identичны).
        // Алиас noAmount В КАВЫЧКАХ — не косметика: Postgres складывает неквотированные
        // идентификаторы в нижний регистр, и строка возвращалась с ключом `noamount`,
        // тогда как фронт читает `f.noAmount` (src/crm/pages/Dashboard.jsx) — приписка
        // «(+N без суммы)» в воронке молча исчезала. SQLite регистр алиаса сохранял,
        // поэтому до перевода это работало. Единственный camelCase-алиас в файле.
        .prepare(`SELECT stage, COUNT(*) n, SUM(COALESCE(amount,0)) sum, SUM((amount IS NULL)::int) "noAmount" FROM deals WHERE NOT (stage IN (${termMarks})) ${pf('AND project_id = ?')} GROUP BY stage`)
        .all(...TERMINAL_STAGES, ...arg),
      db
        .prepare(`SELECT stage, COUNT(*) n, SUM(COALESCE(amount,0)) sum FROM deals WHERE stage IN (${termMarks}) ${pf('AND project_id = ?')} GROUP BY stage`)
        .all(...TERMINAL_STAGES, ...arg),
      db
        .prepare(`SELECT c.*, d.title deal_title, d.id deal_id, d.plan deal_plan FROM contacts c LEFT JOIN deals d ON d.contact_id = c.id AND d.stage = 'Новый' WHERE c.source IN ('site-form','site-chat') AND c.archived = 0 ${pf('AND c.project_id = ?')} ORDER BY c.created_at DESC LIMIT 8`)
        .all(...arg),
      db
        // Без явного IS NOT NULL: `due_date <= ?` для NULL уже даёт NULL (не TRUE),
        // WHERE такую строку и так исключает — условие было избыточным. Заодно
        // обходит баг pg-mem (тесты): `IS NOT NULL AND <=` на индексированной
        // колонке (idx_tasks_due) вместе давали пустой результат при непустых данных —
        // подтверждено изолированной репродукцией, реальный Postgres так не делает.
        .prepare(`SELECT t.*, c.name contact_name FROM tasks t LEFT JOIN contacts c ON c.id = t.contact_id WHERE t.done = 0 AND t.due_date <= ? ${pf('AND (t.contact_id IS NULL OR c.project_id = ?)')} ORDER BY t.due_date LIMIT 20`)
        .all(today, ...arg),
      // «Остывают»: живые сделки, по которым давно ничего не происходило. Точка отсчёта —
      // последнее взаимодействие, а если их не было ни одного, то создание сделки.
      // Сделки с открытой задачей сюда НЕ попадают: про них не забыли, о них
      // договорились — иначе блок быстро превратился бы в шум, который перестают читать.
      // Обезличенные контакты исключены: человек потребовал прекратить обработку,
      // напоминать о нём нельзя (ADR-011).
      // Переписано под перевод на Postgres — исходный вариант (JOIN interactions +
      // GROUP BY + HAVING на агрегате) синтаксически корректен и для Postgres, но
      // тестовый движок pg-mem не тянет эту связку сразу по трём независимым
      // причинам (подтверждено изолированной репродукцией на каждой): агрегат в
      // HAVING через алиас не резолвится (Postgres, в отличие от SQLite, вообще не
      // резолвит алиасы SELECT-списка в HAVING — это была бы правка в любом случае);
      // HAVING с COALESCE(MAX(...), ...) целиком не поддержан («AST parts have not
      // been read»); коррелированный NOT EXISTS/скалярный подзапрос вместе с GROUP BY
      // по колонке из JOIN даёт ложное «column "c.id" does not exist». Ниже —
      // агрегация вынесена в НЕКОРРЕЛИРОВАННУЮ производную таблицу (li), внешний
      // запрос — обычный JOIN без GROUP BY/HAVING вообще: обходит все три места разом
      // и остаётся стандартным, портируемым SQL.
      db
        .prepare(`SELECT d.id, d.title, d.stage, d.amount, d.created_at, d.project_id, c.id contact_id, c.name contact_name, c.source,
            COALESCE(li.last_happened, d.created_at) last_touch,
            (li.last_happened IS NULL)::int no_touch
          FROM deals d
          JOIN contacts c ON c.id = d.contact_id
          LEFT JOIN (SELECT contact_id, MAX(happened_at) last_happened FROM interactions GROUP BY contact_id) li ON li.contact_id = c.id
          LEFT JOIN tasks ot ON ot.contact_id = c.id AND ot.done = 0
          WHERE NOT (d.stage IN (${termMarks}))
            AND c.archived = 0
            AND c.anonymized_at IS NULL
            AND ot.id IS NULL
            AND COALESCE(li.last_happened, d.created_at) < ?
            ${pf('AND d.project_id = ?')}
          ORDER BY last_touch
          LIMIT 8`)
        .all(...TERMINAL_STAGES, coolingBefore, ...arg),
      db
        .prepare(`SELECT i.*, c.name contact_name, u.name user_name FROM interactions i LEFT JOIN contacts c ON c.id = i.contact_id LEFT JOIN users u ON u.id = i.created_by ${pf('WHERE c.project_id = ?')} ORDER BY i.happened_at DESC LIMIT 10`)
        .all(...arg),
      db.prepare(`SELECT COUNT(*) c FROM contacts WHERE archived = 0 ${pf('AND project_id = ?')}`).get(...arg),
      db.prepare(`SELECT COUNT(*) c FROM deals ${pid ? 'WHERE project_id = ?' : ''}`).get(...arg),
      db
        .prepare(`SELECT COUNT(*) c FROM tasks t LEFT JOIN contacts c2 ON c2.id = t.contact_id WHERE t.done = 0 AND t.due_date < ? ${pf('AND (t.contact_id IS NULL OR c2.project_id = ?)')}`)
        .get(today, ...arg),
      // Аналитика: сколько заявок пришло за период и откуда.
      db
        // GROUP BY p.id, p.display_name — не только p.id: реальный Postgres разрешил бы
        // и одно p.id (functional dependency на PK), но pg-mem (тесты) эту оптимизацию
        // не реализует и молча отдаёт NULL вместо display_name — подтверждено
        // изолированной репродукцией. Явное перечисление — валидный SQL в обоих случаях.
        .prepare(`SELECT p.id, p.display_name name, COUNT(*) n FROM contacts c JOIN projects p ON p.id = c.project_id WHERE c.created_at >= ? AND c.archived = 0 ${pf('AND c.project_id = ?')} GROUP BY p.id, p.display_name ORDER BY n DESC`)
        .all(since, ...arg),
      db
        .prepare(`SELECT source, COUNT(*) n FROM contacts WHERE created_at >= ? AND archived = 0 ${pf('AND project_id = ?')} GROUP BY source ORDER BY n DESC`)
        .all(since, ...arg),
      // Сводка сделок удалённых клиентов (ADR-035): входит в число «Оплачено»/«Проиграно» и «всего сделок», но не в воронку
      // открытых — открытых сделок у удалённого клиента больше нет. Сумм в сводке нет (ADR-036): рубли — только по текущим
      // сделкам, erased — сколько из числа приходится на удалённых. SUM в pg — numeric (строка): Number() ниже.
      db.prepare(`SELECT stage, SUM(deals) n FROM deal_totals ${pf('WHERE project_id = ?')} GROUP BY stage`).all(...arg),
    ])
    const erasedDeals = totals.reduce((a, r) => a + Number(r.n || 0), 0)
    const terminal = TERMINAL_STAGES.map((s) => {
      const live = closed.find((r) => r.stage === s)
      const gone = Number(totals.find((r) => r.stage === s)?.n || 0)
      return { stage: s, n: Number(live?.n || 0) + gone, sum: Number(live?.sum || 0), erased: gone }
    })

    return {
      today,
      projectId: pid,
      inbox,
      tasksToday,
      cooling,
      coolingDays: COOLING_DAYS,
      funnel: STAGES.filter((s) => !TERMINAL_STAGES.includes(s)).map((s) => open.find((r) => r.stage === s) || { stage: s, n: 0, sum: 0, noAmount: 0 }),
      terminal,
      activity,
      counts: {
        contacts: contactsCount.c,
        deals: Number(dealsCount.c) + erasedDeals,
        erasedDeals,
        overdue: overdueCount.c,
      },
      stats: {
        days: STATS_DAYS,
        byProject,
        bySource,
      },
    }
  })

  // ---------- экспорт / импорт / CSV ----------
  const ENTITY_NAMES = Object.keys(ENTITIES)

  // экспорт всей базы и CSV — только админ (симметрично импорту): это выгрузка
  // всех клиентских данных и почт команды.
  app.get('/api/crm/export', async (req, reply) => {
    if (req.user.role !== 'admin') return reply.code(403).send({ error: 'admin_only' })
    return await buildDump(db)
  })

  // bodyLimit ОБЯЗАТЕЛЕН и щедрый: у Fastify потолок по умолчанию 1 МБ, и без явного
  // значения любой настоящий дамп отбивался с 413 ещё до входа в обработчик —
  // то есть единственный путь аварийного восстановления (ADR-013: на App Platform
  // нет shell, файл базы туда не положить) не работал на реальной базе вовсе.
  // Проверено независимым ревью: дамп на 1.89 МБ → FST_ERR_CTP_BODY_TOO_LARGE.
  // Соображение о DoS, из-за которого потолок занижен у публичных /api/leads и
  // /api/pd-requests, здесь не действует: эндпоинт admin-only.
  app.post('/api/crm/import', { bodyLimit: 64 * 1024 * 1024 }, async (req, reply) => {
    if (req.user.role !== 'admin') return reply.code(403).send({ error: 'admin_only' })
    const data = req.body
    if (!data || typeof data !== 'object' || !Array.isArray(data.contacts)) return reply.code(400).send({ error: 'bad_file' })
    if (data.version > DUMP_VERSION) return reply.code(400).send({ error: 'newer_version' })
    // Дамп v1 (до 2026-07-30) не содержал запросов ПДн и журнала. Такой файл
    // восстанавливать можно, но затирать им сегодняшние записи об исполнении
    // запросов нельзя — их там просто нет, а не «нет ни одной».
    const hasCompliance = Array.isArray(data.pd_requests)
    // имена колонок из файла — недоверенный ввод; только известные схеме.
    // ВАЖНО: экспорт отдаёт `SELECT *`, поэтому любая новая колонка обязана попасть
    // сюда, иначе импорт своего же экспорта падает с «bad_file». Добавляя колонку
    // в миграции — дописывай её и здесь (и в тест раунд-трипа).
    const EXTRA_COLS = {
      contacts: ['suspicious', 'archived', 'anonymized_at', 'email_opt_out'],
      deals: ['closed_at', 'utm_source', 'utm_medium', 'utm_campaign', 'ref_host', 'landing'],
      tasks: ['done', 'done_at', 'winback_sequence_id'],
      interactions: ['happened_at', 'winback'],
    }
    // У таблиц вне ENTITIES нет конфига CRUD — перечисляем их колонки явно.
    const PLAIN_COLS = {
      pd_requests: ['contact_id', 'kind', 'status', 'requester', 'note', 'source', 'project_id', 'due_date', 'resolved_at', 'resolved_by', 'verified_at', 'verified_by', 'verified_method', 'erased_at', 'outcome', 'free_phone', 'created_at', 'updated_at'],
      audit_log: ['user_id', 'user_email', 'action', 'entity', 'entity_id', 'detail', 'created_at', 'contact_id'],
      consents: ['contact_id', 'deal_id', 'project_id', 'requester', 'version', 'text', 'text_truncated', 'accepted_at', 'created_at', 'provider', 'unlinked_at'],
      nvizor_free_reports: ['record_id', 'object_ref', 'client_name', 'phone_key', 'devices', 'locations', 'photo_hashes', 'used_at', 'created_at'],
      entitlements: ['contact_id', 'project_id', 'plan', 'starts_on', 'expires_on', 'period_days', 'checks_per_period', 'objects', 'stages', 'urgent', 'weekend', 'urgent_paid', 'weekend_paid',
        'parent_report', 'paid_amount', 'credited_from', 'status', 'note', 'reminded_for', 'created_at', 'updated_at'],
      entitlement_checks: ['entitlement_id', 'contact_id', 'phone_key', 'record_id', 'object_ref', 'stage_code', 'kind', 'photos', 'videos', 'report_number',
        'parent_report_number', 'urgent', 'weekend', 'issued_at', 'created_at'],
      client_links: ['contact_id', 'token_hash', 'created_at', 'revoked_at', 'last_used_at', 'expires_on', 'kind', 'expires_at'],
      client_identities: ['contact_id', 'provider', 'subject', 'created_at', 'last_login_at'],
      deal_totals: ['project_id', 'quarter', 'stage', 'deals'],
      settings: ['key', 'value', 'updated_at', 'updated_by'],
    }
    const allowedCols = (n) =>
      PLAIN_COLS[n]
        ? new Set(PLAIN_COLS[n])
        : new Set([...ENTITIES[n].fields, ...(EXTRA_COLS[n] ?? []), 'demo', 'created_at', 'updated_at', 'created_by'])
    const counts = {}
    try {
      await withTransaction(db.pool, async (tx) => {
        // САМОЕ ПЕРВОЕ — ИСКЛЮЧИТЕЛЬНЫЙ барьер обслуживания. Он ждёт, пока
        // завершатся все текущие мутации, и не пускает новые: те берут его же в
        // разделяемом режиме, тоже первым действием (см. withMutation выше и
        // maintenanceBarrier в db-adapter.js). Без него табличные блокировки ниже
        // защищали только запись — обработчик успевал ПРОЧИТАТЬ данные до
        // восстановления и записать уже по восстановленным строкам с теми же id.
        //
        // Он же снимает взаимную блокировку: раздел ПДн берёт pd_requests, затем
        // contacts, а этот цикл — наоборот, и встречное ожидание давало 40P01,
        // который catch ниже превращал в «битый файл» на совершенно целом дампе.
        // Барьер один и всегда первый — замыкать цикл нечему.
        await maintenanceBarrier(tx, true)
        // Дальше — запереть запись во все затрагиваемые таблицы до конца транзакции.
        // Барьер прикрывает пути, которые его берут; табличные блокировки остаются
        // страховкой для всего остального (в т.ч. будущего кода, который про барьер
        // забудет) и от органических вставок между чтением MAX(id) и setval ниже:
        // иначе вставка займёт id, который восстановление тут же вернёт назад, и
        // следующая запись упрётся в PRIMARY KEY. Порядок фиксированный, как и ниже
        // по коду: два одновременных восстановления не встанут в дедлок.
        // idempotency_keys и outbox СОЗНАТЕЛЬНО НЕ запираются, хотя и чистятся выше.
        // Их трогают пути, идущие МИМО барьера: захват ключа (idempotencyClaim) идёт до
        // withMutation, на голом соединении пула, а воркер очереди работает сам по себе.
        // Запирая их, восстановление вешало бы эти пути на неограниченное ожидание —
        // на шаг РАНЬШЕ, чем срабатывает потолок ожидания барьера, то есть ровно тот же
        // DoS, от которого потолок и заведён (найдено red team). Целостности это не
        // стоит ничего: обе таблицы чистятся безусловно, а записи, попавшие в них уже
        // после DELETE, относятся к запросам, которые сами ждут барьера и запишутся
        // после восстановления.
        await lockTablesForRestore(tx, [...DUMP_TABLES, 'winback_sequences'])
        // winback_sequences в дамп не входит и восстановлению не подлежит (серии
        // выводятся из стадии сделки, а стадия в дампе есть) — очищаем безусловно,
        // но НЕ прямо здесь: у неё теперь ДВЕ настоящих FK-связи в обе стороны
        // (перевод на Postgres, schema.sql — в SQLite обеих не было, только
        // ограничение платформы, не решение). tasks.winback_sequence_id ссылается
        // НА winback_sequences (значит удалять её раньше tasks нельзя — навесить
        // «DELETE раньше» здесь уронило бы импорт на FK), а winback_sequences.deal_id/
        // contact_id ссылаются на deals/contacts (значит удалять её позже них тоже
        // нельзя). Единственное окно — СТРОГО между удалением tasks и удалением
        // deals/contacts, поэтому команда вклинена в сам цикл ниже, а не стоит особняком.
        // idempotency_keys тоже вне дампа и тоже чистится безусловно (независимая
        // проверка поймала риск: ОСТАВШИЙСЯ старый ключ после импорта более раннего
        // бэкапа ссылался бы на заявку/запрос, которых после restore уже нет — повтор
        // клиента с этим ключом получил бы закешированный 204 «успех», а сервер не
        // воссоздал бы пропавшую запись — тихая потеря данных именно в момент
        // восстановления, худшее время для этого). Ключи короткоживущие по смыслу
        // (окно ретраев формы — секунды-минуты), восстанавливать их из бэкапа не нужно.
        await tx.prepare('DELETE FROM idempotency_keys').run()
        // outbox — по ТОЙ ЖЕ причине, и это не мелочь: очередь уведомлений намеренно
        // обезличена, в ней лежит только `contactId`, а имя/телефон/почта достаются из
        // БД В МОМЕНТ ОТПРАВКИ (server/telegram.js, ADR-009 — чтобы ПДн не дублировались
        // на диск). После восстановления контакты заменены целиком, и неотправленная
        // строка очереди разрешила бы свой `contactId` в СОВСЕМ ДРУГОГО человека: в MAX
        // ушли бы его имя и телефон под видом свежей заявки, а ссылка в Telegram вела бы
        // на чужую карточку. Пережившая аварию очередь — как раз то, что восстановление
        // и застаёт (воркер ретраит до 20 раз). Потерять неотправленное уведомление здесь
        // дешевле, чем отправить чужие ПДн (найдено независимым ревью).
        await tx.prepare('DELETE FROM outbox').run()
        // Незавершённые входы через Яндекс ID (ADR-029) — вне дампа и привязаны к id контактов, которые после
        // восстановления другие: как idempotency_keys, чистятся безусловно (клиент просто нажмёт кнопку ещё раз).
        await tx.prepare('DELETE FROM oauth_states').run()
        // Таблицы восстанавливаем те, что есть в дампе: из старого файла (v1)
        // запросы ПДн и журнал не придут, и стирать существующие мы не станем.
        // consents младше даже pd_requests: дамп может иметь pd_requests (hasCompliance),
        // но не иметь consents (снят до этой сессии, между появлением ПДн-раздела и
        // появлением согласия) — hasCompliance слишком грубый для этого различия,
        // проверяем наличие СВОЕГО ключа отдельно, тем же принципом, что verified_at
        // ниже: по факту присутствия в JSON, а не по общей версии формата.
        const hasConsents = Array.isArray(data.consents)
        // nvizor_free_reports (v5) — тем же принципом: дамп до её появления её не несёт,
        // и существующие записи Free не стираются. Связей с контактами у неё нет, так что
        // рвать после восстановления нечего.
        const hasFreeReports = Array.isArray(data.nvizor_free_reports)
        // Тарифы клиентов (v6, ADR-019) — в отличие от Free, ПРИВЯЗАНЫ к контактам внешним
        // ключом. Дамп без них (снят до их появления) восстанавливает базу на момент, когда
        // тарифов не было: оставить нынешние значило бы привязать чужие оплаты к другим
        // людям под теми же id, да и DELETE FROM contacts упал бы на внешнем ключе.
        // Поэтому чистим их явно перед циклом — дети раньше родителей.
        const ENTITLEMENT_TABLES = ['entitlements', 'entitlement_checks', 'client_links']
        const hasEntitlements = ENTITLEMENT_TABLES.every((n) => Array.isArray(data[n]))
        const tables = (hasCompliance ? DUMP_TABLES : ENTITY_NAMES)
          .filter((n) => n !== 'consents' || hasConsents)
          .filter((n) => n !== 'nvizor_free_reports' || hasFreeReports)
          .filter((n) => !ENTITLEMENT_TABLES.includes(n) || hasEntitlements)
          // Привязки входа через Яндекс ID (v12, ADR-029) — отдельно от ENTITLEMENT_TABLES: дамп v6–v11 их не несёт, но тарифы в нём есть.
          .filter((n) => n !== 'client_identities' || Array.isArray(data.client_identities))
          // Настройки (v7, ADR-020) — как Free: дамп до их появления их не несёт, и текущие не стираем.
          .filter((n) => n !== 'settings' || Array.isArray(data.settings))
          // Сводка сделок удалённых клиентов (v15, ADR-035): дамп без неё снят, когда сводки не было, — её стираем ниже,
          // иначе удалённые позже сделки, которые этот дамп вернёт, посчитались бы дважды.
          .filter((n) => n !== 'deal_totals' || Array.isArray(data.deal_totals))
        if (!tables.includes('deal_totals')) await tx.prepare('DELETE FROM deal_totals').run()
        // Привязки входа — дети контактов (FK), а дамп их мог не нести: стираем до удаления контактов (id всё равно другие).
        if (!tables.includes('client_identities')) await tx.prepare('DELETE FROM client_identities').run()
        if (!tables.includes('entitlements')) {
          for (const n of [...ENTITLEMENT_TABLES].reverse()) await tx.prepare(`DELETE FROM ${n}`).run()
        }
        // Фото заявок (ADR-022) в дамп не входят, а id контактов после восстановления другие —
        // оставить их значило бы привязать чужие фото к чужим людям. Удаляем все (объекты — очередью).
        await queuePhotoDeletion(tx, { all: true }, now())
        await tx.prepare('DELETE FROM lead_intake').run()
        // удаляем детей раньше родителей (FK), вставляем в прямом порядке
        for (const n of [...tables].reverse()) {
          await tx.prepare(`DELETE FROM ${n}`).run()
          // См. комментарий у DELETE FROM winback_sequences выше — единственное
          // окно, где обе её FK-связи довольны: tasks уже пусты, deals/contacts
          // ещё нет.
          if (n === 'tasks') await tx.prepare('DELETE FROM winback_sequences').run()
        }
        for (const n of tables) {
          const rows = data[n] || []
          const allowed = allowedCols(n)
          const stmtCache = new Map()
          for (const row of rows) {
            // Дамп v15 нёс суммы сводки (ADR-035) — их больше не храним (ADR-036): поле отбрасываем, а не отказываем.
            if (n === 'deal_totals' && row && typeof row === 'object') delete row.amount
            const cols = Object.keys(row).filter((c) => c !== 'id')
            const unknown = cols.find((c) => !allowed.has(c))
            if (unknown) throw new Error(`неизвестное поле «${unknown}» в ${n}`)
            // Сами серии возврата в дамп не входят (это не сущность CRUD), поэтому
            // ссылка на них после импорта указывала бы в пустоту. Обнуляем: задача
            // остаётся обычной, с прежним заголовком и датой. Стадия «Проиграно»
            // у сделки сохраняется, так что смысл не теряется — теряется только
            // авто-снятие напоминаний при возврате сделки в работу.
            if (n === 'tasks' && row.winback_sequence_id != null) row.winback_sequence_id = null
            // Тип «другое» стал «заметкой» (ADR-036) — старый дамп не возвращает прежнее название.
            if (n === 'interactions' && row.type === 'другое') row.type = 'заметка'
            const sig = cols.join(',')
            let stmt = stmtCache.get(sig)
            if (!stmt) {
              stmt = tx.prepare(`INSERT INTO ${n} (id, ${sig}) VALUES (@id, ${cols.map((c) => '@' + c).join(',')})`)
              stmtCache.set(sig, stmt)
            }
            await stmt.run(row)
          }
          counts[n] = rows.length
        }
        // Явная вставка id НЕ продвигает identity-последовательность сама (см.
        // schema.sql, преамбула, и resyncIdentitySequence в db-adapter.js) — без
        // этого следующий органический INSERT в эту таблицу рано или поздно
        // столкнётся с уже занятым восстановленным id. Только для таблиц, где
        // явный id вообще был вставлен (пустой rows — нечего резинхронизировать,
        // и нет риска гонки с уже идущей вставкой без явного id).
        //
        // ПОСЛЕ всего цикла вставки, а не внутри него: setval нетранзакционен,
        // откат его не отменяет. Пока вызов стоял внутри цикла, падение на
        // ПЯТОЙ таблице оставляло счётчики первых четырёх уже переписанными,
        // хотя их строки откатились. Теперь до этой строки доходит только
        // импорт, у которого все таблицы вставились успешно. Вместе с монотонным
        // GREATEST в самой функции это закрывает оба конца проблемы: сюда не
        // попадёт неудавшийся импорт, а если COMMIT всё же не пройдёт — счётчик
        // окажется лишь завышен, что безвредно (разрыв в нумерации), а не занижен.
        for (const n of tables) {
          if ((data[n] || []).length) await resyncIdentitySequence(tx, n)
        }
        // Старый дамп (v1) запросов ПДн не содержит: существующие оставляем как
        // юридический след, но привязку к контакту рвём — контакты только что
        // заменены целиком, и ссылка могла бы указать на ДРУГОГО человека с тем же id.
        // Сам запрос остаётся читаемым: в нём есть адрес заявителя, вид, срок и статус.
        // Та же логика для consents, отдельно от ветки hasCompliance ниже: contacts/
        // deals в любом случае только что заменены целиком (они всегда в tables), а
        // если сам дамп consents не нёс (!hasConsents — v1 ИЛИ дамп между появлением
        // pd_requests и появлением consents), таблица выше НЕ вошла в wipe-цикл —
        // существующие строки живы, но их contact_id/deal_id могли достаться СОВСЕМ
        // другому человеку/сделке с тем же id. Согласие как факт остаётся читаемым
        // (version/text/accepted_at никуда не делись) — рвём только привязку.
        if (!hasConsents) {
          await tx.prepare('UPDATE consents SET contact_id = NULL, deal_id = NULL WHERE contact_id IS NOT NULL OR deal_id IS NOT NULL').run()
        }
        if (!hasCompliance) {
          await tx.prepare('UPDATE pd_requests SET contact_id = NULL, updated_at = ? WHERE contact_id IS NOT NULL').run(now())
        } else if (!(data.pd_requests ?? []).some((r) => Object.prototype.hasOwnProperty.call(r, 'verified_at'))) {
          // Бэкфилл — ТОЛЬКО если verified_at ОТСУТСТВУЕТ как ключ у ВСЕХ строк дампа
          // (значит дамп снят до появления этой колонки). hasOwnProperty проверяет
          // именно наличие ключа в исходном JSON, не итоговое значение в БД (там null
          // неотличим от null) — иначе безусловный бэкфилл путал бы «поля не было» с
          // «поле было и было null» (последнее — законно неподтверждённый запрос из
          // АКТУАЛЬНОГО дампа, см. соседний тест «актуальный дамп с законным null»).
          //
          // И даже для по-настоящему старого дампа — не грандфазеринг всего подряд,
          // тем же правилом, что в миграции v10 (db.js): открытые публичные запросы
          // (source='site-form', status='new' — единственный статус открытого запроса
          // до появления pending_unverified) НИКОГДА не проходили верификацию, задним
          // числом объявлять их подтверждёнными значило бы восстановить бэкапом ровно
          // ту дыру для имперсонации, ради закрытия которой verified_at появился.
          // 'done'/'rejected' — явным списком, а не «status != 'new'»: у ИМПОРТА (в
          // отличие от миграции, где pending_unverified раньше физически не мог
          // существовать) дамп мог быть текущего формата с уже вырезанным ключом
          // verified_at (см. тест) — тогда status='pending_unverified' у публичного
          // запроса уже стоит, и «!= 'new'» ошибочно засчитал бы его закрытым.
          await tx.prepare(`UPDATE pd_requests SET verified_at = COALESCE(resolved_at, created_at)
            WHERE verified_at IS NULL AND (source = 'manual' OR status IN ('done', 'rejected'))`).run()
          // NOT (status IN (...)) — та же обходка бага pg-mem в BIndex.nin на
          // индексированной колонке, что и у stage выше (idx_pd_open начинается с status).
          await tx.prepare(`UPDATE pd_requests SET status = 'pending_unverified'
            WHERE verified_at IS NULL AND source != 'manual' AND NOT (status IN ('done', 'rejected'))`).run()
        }
      })
    } catch (err) {
      // РАЗЛИЧАЕМ «файл плохой» и «база сейчас не может». Раньше сюда сваливалось всё
      // подряд, и владелец во время аварии видел «дамп повреждён» на совершенно целом
      // бэкапе — и мог его выбросить. Это уже случалось с взаимной блокировкой (40P01),
      // а после этой сессии внутрь try добавились ещё и ожидание барьера, LOCK TABLE и
      // страж «COMMIT выполнился как ROLLBACK» — все три отказывают по причинам, не
      // имеющим отношения к содержимому файла.
      //
      // Классы SQLSTATE: 08* — обрыв связи, 40* — откат/дедлок/сериализация, 53* —
      // нехватка ресурсов, 57* — вмешательство оператора и завершение работы, 55P03 —
      // не дождались блокировки. Всё это повторяемо: отдаём 503 и прямо говорим, что
      // файл ни при чём. Остальное (неизвестная колонка, чужой формат, нарушение
      // внешнего ключа) — по-прежнему 400 bad_file.
      const sqlState = String(err?.code ?? '')
      const transient = err?.maintenanceBusy || /^(08|40|53|57)/.test(sqlState) || sqlState === '55P03' ||
        String(err?.message ?? '').includes('COMMIT выполнился как ROLLBACK')
      if (transient) {
        req.log?.error?.({ err: String(err), sqlState }, 'import: временный отказ базы, файл не при чём')
        return reply.code(503).send({
          error: 'db_unavailable',
          hint: 'база временно недоступна — файл цел, повторите восстановление',
          detail: String(err),
        })
      }
      return reply.code(400).send({ error: 'bad_file', detail: String(err) })
    }
    await audit(req, 'import', 'all', 0)
    // Удаления, сделанные после снятия этого дампа, повторяются по актам (ADR-036): акты в дамп не входят и импортом не
    // трогаются, карточка с тем же номером и временем создания — та самая, что уже удалена.
    let replayed = null
    try { replayed = await replayErasures() } catch (err) { app.log?.error?.({ code: err?.code }, 'import: replay of erasures failed') }
    return { ok: true, counts, replayed }
  })

  app.get('/api/crm/contacts.csv', async (req, reply) => {
    if (req.user.role !== 'admin') return reply.code(403).send({ error: 'admin_only' })
    const rows = await db.prepare('SELECT name, company, phone, email, messenger, source FROM contacts WHERE archived = 0 AND demo = 0 ORDER BY name').all()
    const esc = (v) => {
      let s = String(v ?? '')
      // защита от формул: имена приходят с публичной формы, Excel исполняет =/+/-/@.
      // Исключение — значение, которое целиком телефон («+7 (921) 555-14-88»): с
      // ведущим «+» и одними цифрами/скобками/дефисами формулой оно не станет, а
      // апостроф испортил бы номер (задание сайтов 2026-10-03, §4).
      const isPhone = /^\+\d[\d\s()-]*$/.test(s)
      if (!isPhone && /^[=+\-@\t\r]/.test(s)) s = `'${s}`
      return /[";\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
    }
    const csv = ['Имя;Компания;Телефон;Email;Мессенджер;Источник', ...rows.map((r) => [r.name, r.company, r.phone, r.email, r.messenger, r.source].map(esc).join(';'))].join('\r\n')
    reply.header('content-type', 'text/csv; charset=utf-8').header('content-disposition', 'attachment; filename="contacts.csv"')
    return '﻿' + csv
  })

  // ---------- пользователи (admin) ----------
  app.get('/api/crm/users', async (req) =>
    ({ items: await db.prepare('SELECT id, name, email, role, full_name, position, created_at FROM users').all() }))

  app.post('/api/crm/users', async (req, reply) => {
    if (req.user.role !== 'admin') return reply.code(403).send({ error: 'admin_only' })
    const { name, email, password, role } = req.body ?? {}
    const newRole = role === 'admin' ? 'admin' : 'member'
    // Админский пароль держит стойкость сам, раз лимитеры логина её не гарантируют
    // (см. auth.js) — порог выше и для новых админов, не только для bootstrap.
    const minLen = newRole === 'admin' ? MIN_ADMIN_PASSWORD_LENGTH : MIN_PASSWORD_LENGTH
    if (!name || !email || !password || password.length < minLen) return reply.code(400).send({ error: 'bad_input' })
    try {
      const info = await db.prepare('INSERT INTO users (name, email, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?) RETURNING id').run(trim(name, 100), trim(email, 200).toLowerCase(), await hashPassword(password), newRole, now())
      await audit(req, 'create', 'users', info.lastInsertRowid)
      return { ok: true, id: info.lastInsertRowid }
    } catch {
      return reply.code(400).send({ error: 'email_taken' })
    }
  })

  app.patch('/api/crm/users/:id', async (req, reply) => {
    if (req.user.role !== 'admin') return reply.code(403).send({ error: 'admin_only' })
    const id = Number(req.params.id)
    if (!Number.isInteger(id)) return reply.code(400).send({ error: 'bad_id' })
    // Существование проверяем ДО записи — иначе несуществующий/битый id молча
    // отдаёт {ok:true} (0 задетых строк ничем не отличается от успеха), а админ
    // решает, что пароль сброшен или имя сменилось, хотя на деле ничего не произошло.
    const existing = await db.prepare('SELECT id, role FROM users WHERE id = ?').get(id)
    if (!existing) return reply.code(404).send({ error: 'not_found' })
    const { password, name, fullName, position } = req.body ?? {}
    if (password) {
      // Валидация — ДО любой записи. Раньше имя уже уходило в UPDATE, а невалидный
      // пароль возвращал 400 уже после этого: ответ «ничего не сохранено», а на
      // самом деле имя изменилось — Codex поймал это как частичную запись.
      // Порог зависит от РОЛИ ЦЕЛИ, не от того, кто меняет пароль: смена пароля
      // существующему админу обязана требовать те же 16 символов, что и создание —
      // иначе минимум обходится через смену пароля после создания слабой учётки.
      // Роль берём из уже прочитанной строки existing — отдельный SELECT ровно за тем
      // же самым был лишним обращением к базе (при SQLite оно стоило почти ничего,
      // с Postgres это сетевой round-trip на каждую смену пароля).
      const minLen = existing.role === 'admin' ? MIN_ADMIN_PASSWORD_LENGTH : MIN_PASSWORD_LENGTH
      if (typeof password !== 'string' || password.length < minLen) return reply.code(400).send({ error: 'bad_input' })
    }
    if (name) await db.prepare('UPDATE users SET name = ? WHERE id = ?').run(trim(name, 100), id)
    // ФИО и должность сотрудника для актов об уничтожении ПДн (ADR-037) — админ может заполнить за сотрудника.
    if (typeof fullName === 'string') await db.prepare('UPDATE users SET full_name = ? WHERE id = ?').run(trim(fullName, 200).replace(/\s+/g, ' '), id)
    if (typeof position === 'string') await db.prepare('UPDATE users SET position = ? WHERE id = ?').run(trim(position, 200).replace(/\s+/g, ' '), id)
    if (password) {
      // смена пароля инвалидирует все сессии пользователя
      await db.prepare('UPDATE users SET password_hash = ?, token_version = token_version + 1 WHERE id = ?').run(await hashPassword(password), id)
    }
    await audit(req, 'update', 'users', id)
    return { ok: true }
  })

  app.delete('/api/crm/users/:id', async (req, reply) => {
    if (req.user.role !== 'admin') return reply.code(403).send({ error: 'admin_only' })
    const id = Number(req.params.id)
    if (!Number.isInteger(id)) return reply.code(400).send({ error: 'bad_id' })
    if (id === req.user.id) return reply.code(400).send({ error: 'cannot_delete_self' })
    // Как и в PATCH выше: без этой проверки удаление несуществующего id отвечает
    // {ok:true}, ничего не удалив, — админ считает, что доступ отозван.
    if (!(await db.prepare('SELECT 1 FROM users WHERE id = ?').get(id))) return reply.code(404).send({ error: 'not_found' })
    await db.prepare('UPDATE users SET token_version = token_version + 1 WHERE id = ?').run(id)
    // История входов и ссылки из писем привязаны к пользователю внешним ключом (ADR-020).
    await db.prepare('DELETE FROM login_events WHERE user_id = ?').run(id)
    await db.prepare('DELETE FROM auth_tokens WHERE user_id = ?').run(id)
    await db.prepare('DELETE FROM users WHERE id = ?').run(id)
    await audit(req, 'delete', 'users', id)
    return { ok: true }
  })

  // ---------- демо-данные ----------
  app.post('/api/crm/demo-seed', async (req) => {
    const ts = now()
    const LAB = 1
    const VIZOR = 2
    await withMutation(async (tx) => {
      const c = async (name, company, extra = {}) =>
        (await tx.prepare("INSERT INTO contacts (name, company, phone, email, source, project_id, demo, created_at, updated_at, created_by) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?) RETURNING id")
          .run(name, company, extra.phone ?? '', extra.email ?? '', extra.source ?? 'manual', extra.project ?? LAB, ts, ts, req.user.id)).lastInsertRowid
      const id1 = await c('Марина Соколова', 'ООО «Северный свет»', { phone: '+7 921 555-14-88', source: 'site-form' })
      const id2 = await c('Дмитрий Иванов', '«Балтика-Транс»', { email: 'd.ivanov@baltika.ru' })
      const id3 = await c('Арсений', '', { source: 'site-chat' })
      const id4 = await c('Ольга Р.', 'ЖК «Приморский»', { phone: '+7 911 204-77-31', source: 'site-form', project: VIZOR })
      const d = async (cid, title, stage, amount, project = LAB) =>
        (await tx.prepare('INSERT INTO deals (contact_id, title, stage, amount, project_id, demo, created_at, updated_at, created_by) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?) RETURNING id').run(cid, title, stage, amount, project, ts, ts, req.user.id)).lastInsertRowid
      await d(id1, 'Внедрение ИИ в документооборот', 'Новый', 340000)
      const deal2 = await d(id2, 'Пилот: ассистент для логистики', 'Переговоры', 780000)
      await d(id3, 'Чат-бот для клиники', 'Контакт', 210000)
      await d(id4, 'Контроль отделки квартиры по фото', 'Новый', 45000, VIZOR)
      await tx.prepare('INSERT INTO tasks (title, contact_id, deal_id, due_date, demo, created_at, updated_at, created_by) VALUES (?, ?, ?, ?, 1, ?, ?, ?)').run('Позвонить Иванову по пилоту', id2, deal2, mskToday(-1), ts, ts, req.user.id)
      await tx.prepare('INSERT INTO tasks (title, contact_id, due_date, demo, created_at, updated_at, created_by) VALUES (?, ?, ?, 1, ?, ?, ?)').run('Отправить КП «Северный свет»', id1, mskToday(), ts, ts, req.user.id)
      await tx.prepare('INSERT INTO interactions (contact_id, deal_id, type, note, happened_at, demo, created_at, updated_at, created_by) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?)').run(id2, deal2, 'звонок', 'Обсудили пилот, ждёт КП до пятницы', ts, ts, ts, req.user.id)
    })
    await audit(req, 'demo-seed', 'all', 0)
    return { ok: true }
  })

  app.delete('/api/crm/demo', async (req) => {
    // Демо-контакт, на котором завели НАСТОЯЩУЮ сделку, удалить нельзя: у
    // `deals.contact_id` теперь настоящий `NOT NULL REFERENCES`, и прежний безусловный
    // DELETE ронял всю транзакцию на внешнем ключе — кнопка отвечала 500 навсегда, без
    // объяснений (найдено red team). Демо-контакты видны в общем списке, а обработчик
    // создания колонку `demo` не ставит, так что путь этот совершенно обычный.
    // Оставляем таких и честно говорим сколько: молча пропустить значило бы соврать
    // про «демо-данные удалены».
    const kept = await withMutation(async (tx) => {
      for (const n of ['interactions', 'tasks']) await tx.prepare(`DELETE FROM ${n} WHERE demo = 1`).run()
      await tx.prepare('DELETE FROM deals WHERE demo = 1').run()
      const busy = await tx
        .prepare('SELECT COUNT(*) c FROM contacts WHERE demo = 1 AND id IN (SELECT contact_id FROM deals)')
        .get()
      await tx.prepare('DELETE FROM contacts WHERE demo = 1 AND id NOT IN (SELECT contact_id FROM deals)').run()
      return Number(busy.c)
    })
    await audit(req, 'demo-clear', 'all', 0, kept ? `оставлено демо-контактов с настоящими сделками: ${kept}` : '')
    return { ok: true, kept }
  })

  // ---------- права субъекта ПДн (152-ФЗ) ----------
  // Политика на сайтах обещает исполнить запрос за 10 рабочих дней. Здесь механизм,
  // который это обещание выполняет: регистрация запроса → дедлайн → удаление карточки.
  //
  // Удаляем, а не обезличиваем (ADR-035, было ADR-011): обезличенная сделка с суммой и
  // датой оставалась ПДн — по документу об оплате человека можно было найти. Чтобы
  // итоги за прошлые периоды не поехали, сделки сначала прибавляются к сводке
  // deal_totals (проект, квартал, стадия). Что удаляется — eraseContact ниже.
  // pending_unverified — дефолтный статус для публичного приёма (source='site-form',
  // см. POST /api/pd-requests ниже): личность отправителя веб-форма не подтверждает,
  // им может быть кто угодно, знающий контакт жертвы. Ручной ввод сотрудником
  // (source='manual') сразу получает 'new' — личность уже подтверждена самим фактом
  // разговора. PATCH {erase:true} блокирует исполнение, пока статус не переведён
  // дальше pending_unverified — это и есть шаг «человек проверил» (ADR-015).
  const PD_STATUSES = ['pending_unverified', 'new', 'done', 'rejected']
  // Как подтверждена личность по запросу с сайта — всегда по контакту ИЗ КАРТОЧКИ:
  // звонок или сообщение на номер, ответ с адреса почты. 'manual' — только для
  // запроса, заведённого сотрудником вручную (разговор уже состоялся).
  const PD_VERIFY_METHODS = { call: 'звонок', message: 'сообщение на номер', email: 'ответ с почты' }
  // Итог закрытого запроса — код из списка (ADR-036): при закрытии свободный текст (note) стирается — в нём могли оказаться
  // адрес объекта и данные других людей; остаются вид, итог, контакт заявителя и отметка о подтверждении личности.
  const PD_OUTCOMES = {
    provided: 'сведения предоставлены',
    corrected: 'данные исправлены',
    erased: 'данные удалены',
    stopped: 'обработка прекращена',
    no_data: 'данных о заявителе нет',
    not_verified: 'отказ: личность не подтверждена',
    legal_hold: 'отказ: данные нужно хранить по закону',
    duplicate: 'повторный запрос',
    other: 'другое',
  }
  // Контакт заявителя из карточки — если в запросе его нет (запрос заведён по номеру карточки): после удаления карточки
  // только он и скажет, чьи данные удалены (акт, п. 3 «б» приказа РКН № 179).
  const contactOfCard = (c) => [c?.phone, c?.email, c?.messenger].map((v) => String(v || '').trim()).filter(Boolean).join(', ').slice(0, 300)

  // ---------- удаление карточки клиента (ADR-035, задание сайта 2026-12-13) ----------
  // Право на удаление исполняется удалением, а не обезличиванием: обезличенная карточка со сделками (сумма, даты, заголовок)
  // оставалась ПДн — по документу об оплате человека можно найти. Сделки перед удалением прибавляются к сводке deal_totals
  // (проект, квартал, стадия: число и сумма), чтобы итоги «Оплачено»/«Проиграно» на главной не поехали.

  // Квартал по МСК: '2026-Q4'. Негодная дата — квартал сегодняшнего дня (сделка всё равно учтётся).
  const mskQuarter = (iso) => {
    let ms = Date.parse(iso)
    if (!Number.isFinite(ms)) ms = Date.now()
    const d = new Date(ms + 3 * 3600e3)
    return `${d.getUTCFullYear()}-Q${Math.floor(d.getUTCMonth() / 3) + 1}`
  }

  // Сделки — в сводку: сначала считаем в памяти (по ключу проект+квартал+стадия), потом одна запись на ключ. Только число
  // сделок, без суммы (ADR-036, решение владельца 2026-12-14): в ячейке с одной оплатой сумма совпадала бы с документом об
  // оплате, а укрупнение периода этого не лечит — следующая сделка снова может оказаться одна. Демо-сделки не считаем.
  async function addDealsToTotals(tx, deals) {
    const counts = new Map()
    for (const d of deals) {
      if (Number(d.demo)) continue
      const quarter = mskQuarter(TERMINAL_STAGES.includes(d.stage) && d.closed_at ? d.closed_at : d.created_at)
      const key = `${d.project_id}|${quarter}|${d.stage}`
      const row = counts.get(key) || counts.set(key, { project_id: d.project_id, quarter, stage: d.stage, deals: 0 }).get(key)
      row.deals += 1
    }
    for (const r of counts.values()) {
      await tx.prepare(`INSERT INTO deal_totals (project_id, quarter, stage, deals) VALUES (?, ?, ?, ?)
        ON CONFLICT (project_id, quarter, stage) DO UPDATE SET deals = deal_totals.deals + EXCLUDED.deals`)
        .run(r.project_id, r.quarter, r.stage, r.deals)
    }
  }

  // Всё, что держится за карточку, КРОМЕ сделок и самой строки контакта: общее для обычного удаления (DELETE, только без
  // сделок) и eraseContact. Номер карточки в журнале (scrubContactAudit) вызывающий стирает ДО этого — по задачам, ссылкам
  // и фото находятся записи журнала, написанные до audit_log.contact_id. c — строка контакта с phone/email/messenger,
  // прочитанная до удаления. Новая таблица со ссылкой на контакт — допиши сюда (и в MERGE_TABLES).
  async function deleteContactRows(tx, c, ts) {
    // Задачи, в том числе напоминания воронки возврата, — раньше серий (FK tasks → winback_sequences).
    await tx.prepare('DELETE FROM tasks WHERE contact_id = ? OR winback_sequence_id IN (SELECT id FROM winback_sequences WHERE contact_id = ?)').run(c.id, c.id)
    await tx.prepare('DELETE FROM winback_sequences WHERE contact_id = ?').run(c.id)
    await tx.prepare('DELETE FROM interactions WHERE contact_id = ?').run(c.id)
    // Фото заявок, файлы этапа, отчёты, письма (ADR-022, ADR-025): строки — сразу, объекты из бакета — очередью.
    await queuePhotoDeletion(tx, { contactId: c.id }, ts)
    await tx.prepare('DELETE FROM lead_intake WHERE contact_id = ?').run(c.id)
    // Записи тарифа Free приложения NVizor с тем же телефоном — признаки того же человека (server/nvizor.js).
    await deleteNvizorFreeReportsForPhone(tx, c.phone)
    // Тарифы, выданные проверки, личные ссылки и привязки входа (ADR-019, ADR-029).
    await deleteEntitlementsForContact(tx, c.id, [c.phone, c.messenger])
    // Слепки согласия — целиком (их requester — сырой контакт человека), и осиротевшие legacy-восстановлением строки того
    // же человека (contact_id уже NULL; ADR-015, раунды 21–26: сравнение — с нормализацией телефона, email с «@» не телефон).
    await tx.prepare('DELETE FROM consents WHERE contact_id = ?').run(c.id)
    const orphanIds = await orphanedConsentIds(tx, c.project_id, [c.phone, c.email, c.messenger])
    if (orphanIds.length) await tx.prepare(`DELETE FROM consents WHERE id IN (${orphanIds.map(() => '?').join(',')})`).run(...orphanIds)
    // Запрос субъекта остаётся подтверждением исполнения, но номер удалённой карточки ему больше не нужен.
    await tx.prepare('UPDATE pd_requests SET contact_id = NULL, updated_at = ? WHERE contact_id = ?').run(ts, c.id)
  }

  /**
   * Удалить карточку клиента со всем, что о нём есть (ADR-035): по требованию субъекта, по сроку хранения (3 года после
   * последнего обращения) и для карточек, обезличенных до ADR-035. Сделки — в сводку deal_totals, потом удаляются; запись
   * журнала — без номера карточки. Возвращает null, если карточки нет.
   *
   * parentTx — опционально: PATCH запроса ПДн удаляет карточку в своей транзакции вместе со сменой статуса. Вложенных
   * транзакций адаптер не поддерживает (db-adapter.js) — при parentTx работаем на нём, не открывая свою.
   * stillDue(tx, contact) — для удаления по сроку: перепроверка ВНУТРИ транзакции, под блокировкой строки (клиент мог
   * написать снова между отбором и удалением); false — карточку не трогаем.
   * reason — причина для акта об уничтожении (ACT_REASONS в acts.js, ADR-036); pdRequest — { id, created_at, requester }
   * запроса субъекта: по нему — отдельный акт с контактом из запроса, без него — суточный акт с одним номером карточки.
   */
  async function eraseContact(contactId, req, parentTx = null, { detail = 'исполнение запроса субъекта ПДн: удаление', stillDue, reason = 'request_delete', pdRequest = null } = {}) {
    const run = async (tx) => {
      // Чтение — внутри транзакции и под блокировкой: во время восстановления дампа иначе решение принималось бы по
      // старым данным, а удаление шло бы по восстановленной строке с тем же id — по другому человеку.
      const c = await tx.prepare('SELECT * FROM contacts WHERE id = ? FOR UPDATE').get(contactId)
      if (!c) return null
      if (stillDue && !(await stillDue(tx, c))) return null
      const ts = now()
      // Что о человеке есть — ДО удаления: категории ПДн и системы для акта (приказ РКН № 179, п. 3 «г», «е»).
      const facts = await collectErasureFacts(tx, c)
      await scrubContactAudit(tx, c.id)
      const deals = await tx.prepare('SELECT id, project_id, stage, demo, created_at, closed_at FROM deals WHERE contact_id = ? FOR UPDATE').all(c.id)
      await addDealsToTotals(tx, deals)
      if (deals.length) {
        const ids = deals.map((d) => d.id)
        const marks = ids.map(() => '?').join(',')
        // Чужие ссылки на эти сделки (после слияния или ручной правки) — только рвём, как DELETE сделки.
        await tx.prepare(`DELETE FROM tasks WHERE winback_sequence_id IN (SELECT id FROM winback_sequences WHERE deal_id IN (${marks}))`).run(...ids)
        await tx.prepare(`UPDATE tasks SET deal_id = NULL WHERE deal_id IN (${marks})`).run(...ids)
        await tx.prepare(`UPDATE interactions SET deal_id = NULL WHERE deal_id IN (${marks})`).run(...ids)
        await tx.prepare(`UPDATE consents SET deal_id = NULL WHERE deal_id IN (${marks})`).run(...ids)
        await tx.prepare(`DELETE FROM winback_sequences WHERE deal_id IN (${marks})`).run(...ids)
        for (const id of ids) await queuePhotoDeletion(tx, { dealId: id }, ts)
        await tx.prepare(`DELETE FROM lead_intake WHERE deal_id IN (${marks})`).run(...ids)
      }
      await deleteContactRows(tx, c, ts)
      await tx.prepare('DELETE FROM deals WHERE contact_id = ?').run(c.id)
      await tx.prepare('DELETE FROM contacts WHERE id = ?').run(c.id)
      // Акт об уничтожении (ADR-036) — в той же транзакции: удаление без акта не случается. Номер карточки и время её
      // создания в акте — по ним CRM узнаёт эту карточку, если её вернёт восстановление базы (replayErasures).
      const counted = deals.filter((d) => !Number(d.demo)).length
      const actId = await recordErasure(tx, {
        reason, actDate: mskToday(), pdRequest, ts, facts, performer: performerOf(req),
        card: { id: c.id, created_at: c.created_at, deals: counted, files: facts.files, erased_at: ts },
        destroyedBy: req.user?.id ? (req.user.name ? `${req.user.name} (${req.user.email})` : req.user.email) : 'CRM (автоматически)',
      })
      // Без номера карточки (ADR-034): что сделано и когда. Чей запрос исполнен — в самом запросе (pd_requests) и в акте.
      const text = `${detail}; сделок в сводку: ${counted}; акт № ${actId}`
      const entry = await audit(req, 'delete', 'contacts', null, text, tx)
      await appendActLog(tx, actId, actLogEntry(req, 'удаление карточки клиента', text, entry?.at || ts), ts)
      return { id: c.id, deals: deals.length, actId }
    }
    return parentTx ? run(parentTx) : withMutation(run)
  }

  // Системные удаления (по сроку хранения, остатки обезличивания) — от имени «system», как ночная уборка ссылок.
  const SYSTEM_REQ = { user: { id: null, email: 'system' } }

  // Срок хранения — 3 года после последнего обращения клиента (ADR-035, правила — ADR-036, задание сайта 2026-12-14; политика
  // перечисляет их списком, п. 6 ч. 7 ст. 14 152-ФЗ — меняя правило, меняй и текст политики через задание сайту).
  // Последнее обращение — самая поздняя из дат:
  //   - создание карточки;
  //   - создание или закрытие сделки;
  //   - звонок, встреча, письмо, сообщение (CONTACT_TYPES; не заметка и не запись серии «вернуть клиента») — меньшая из
  //     «когда было» и «когда записано»: дата из будущего срок не продлевает;
  //   - оформление тарифа, его окончание (у действующего) или отмена (у отменённого и зачтённого — дата отмены);
  //   - проверка по тарифу, опубликованный отчёт (меньшая из даты события и даты записи);
  //   - выдача ссылки в кабинет, вход в кабинет по ссылке, привязка и вход через Яндекс ID / VK ID;
  //   - загрузка файлов клиентом.
  // Даты сравниваются по первым 10 символам ('YYYY-MM-DD'). Очистку блокирует ТОЛЬКО действующий тариф со сроком
  // (hasActiveTariff); бессрочная ссылка и тариф без даты окончания (пакет, разовая проверка) — нет.
  const RETENTION_YEARS = 3
  const CONTACT_TYPES = ['звонок', 'встреча', 'письмо', 'сообщение']
  async function lastActivity(q, contactIds) {
    const res = new Map(contactIds.map((id) => [id, { last: '' }]))
    if (!contactIds.length) return res
    const marks = contactIds.map(() => '?').join(',')
    const ids = contactIds
    const bump = (id, v) => { const r = res.get(Number(id)); const d = String(v || '').slice(0, 10); if (r && d > r.last) r.last = d }
    const earlier = (a, b) => (!a ? b : !b ? a : String(a) < String(b) ? a : b)
    for (const r of await q.prepare(`SELECT id, created_at FROM contacts WHERE id IN (${marks})`).all(...ids)) bump(r.id, r.created_at)
    for (const r of await q.prepare(`SELECT contact_id, happened_at, created_at FROM interactions WHERE contact_id IN (${marks}) AND winback = 0
      AND type IN (${CONTACT_TYPES.map(() => '?').join(',')})`).all(...ids, ...CONTACT_TYPES)) bump(r.contact_id, earlier(r.happened_at, r.created_at))
    for (const r of await q.prepare(`SELECT contact_id, MAX(created_at) a, MAX(closed_at) b FROM deals WHERE contact_id IN (${marks}) GROUP BY contact_id`).all(...ids)) { bump(r.contact_id, r.a); bump(r.contact_id, r.b) }
    for (const r of await q.prepare(`SELECT contact_id, status, created_at, expires_on, updated_at FROM entitlements WHERE contact_id IN (${marks})`).all(...ids)) {
      bump(r.contact_id, r.created_at)
      bump(r.contact_id, r.status === 'active' ? r.expires_on : earlier(r.expires_on, String(r.updated_at || '').slice(0, 10)))
    }
    for (const r of await q.prepare(`SELECT contact_id, issued_at, created_at FROM entitlement_checks WHERE contact_id IN (${marks})`).all(...ids)) bump(r.contact_id, earlier(r.issued_at, r.created_at))
    for (const r of await q.prepare(`SELECT contact_id, published_at, created_at FROM reports WHERE contact_id IN (${marks})`).all(...ids)) bump(r.contact_id, earlier(r.published_at, r.created_at))
    for (const r of await q.prepare(`SELECT contact_id, MAX(created_at) a, MAX(last_login_at) b FROM client_identities WHERE contact_id IN (${marks}) GROUP BY contact_id`).all(...ids)) { bump(r.contact_id, r.a); bump(r.contact_id, r.b) }
    for (const r of await q.prepare(`SELECT contact_id, MAX(last_used_at) a, MAX(created_at) b FROM client_links WHERE contact_id IN (${marks}) GROUP BY contact_id`).all(...ids)) { bump(r.contact_id, r.a); bump(r.contact_id, r.b) }
    for (const r of await q.prepare(`SELECT contact_id, MAX(created_at) v FROM upload_files WHERE contact_id IN (${marks}) GROUP BY contact_id`).all(...ids)) bump(r.contact_id, r.v)
    return res
  }
  // Действующий тариф со сроком: начался, не кончился, не отменён. Только он блокирует очистку по сроку (решение владельца
  // 2026-12-14): бессрочная ссылка больше не защищает, тариф без даты окончания — тоже.
  const hasActiveTariff = async (q, id, today) => Boolean(await q.prepare(`SELECT id FROM entitlements WHERE contact_id = ? AND status = 'active'
    AND starts_on <= ? AND expires_on IS NOT NULL AND expires_on >= ?`).get(id, today, today))
  // Срок вышел: последнее обращение раньше порога и действующего тарифа нет. Тот же вопрос — и при отборе, и под блокировкой.
  const retentionDue = async (q, id, cutoff, today) => {
    const a = (await lastActivity(q, [id])).get(id)
    return Boolean(a) && a.last < cutoff && !(await hasActiveTariff(q, id, today))
  }
  const retentionCutoff = (today) => `${Number(today.slice(0, 4)) - RETENTION_YEARS}${today.slice(4, 10)}`

  /**
   * Ночная уборка ПДн (ADR-035): 1) карточки, обезличенные до ADR-035 (и вернувшиеся из старого дампа), — удаляются;
   * 2) карточки без обращений дольше 3 лет и без действующего доступа — удаляются (политика, раздел 5). Каждая — своей
   * транзакцией, с перепроверкой под блокировкой. Возвращает число удалённых; в лог — только числа.
   */
  async function runRetentionSweep({ today = mskToday() } = {}) {
    let anonymized = 0
    let expired = 0
    let failed = 0
    // Сбой на одной карточке не останавливает остальные: иначе каждую ночь уборка спотыкалась бы о ту же строку.
    // В лог — только код ошибки (текст ошибки Postgres может нести номер карточки, ADR-034).
    const tryErase = async (...args) => {
      try { return await eraseContact(...args) } catch (err) {
        failed++
        app.log?.error?.({ code: err.code }, 'retention erase failed')
        return null
      }
    }
    for (const { id } of await db.prepare('SELECT id FROM contacts WHERE anonymized_at IS NOT NULL ORDER BY id').all()) {
      const r = await tryErase(id, SYSTEM_REQ, null, {
        reason: 'legacy',
        detail: 'удаление карточки, обезличенной раньше (до перехода на удаление)',
        stillDue: async (tx) => Boolean((await tx.prepare('SELECT anonymized_at FROM contacts WHERE id = ?').get(id))?.anonymized_at),
      })
      if (r) anonymized++
    }
    const cutoff = retentionCutoff(today)
    // Кандидаты — по дате создания карточки (раньше порога), остальное — lastActivity порциями.
    const candidates = (await db.prepare('SELECT id FROM contacts WHERE created_at < ? ORDER BY id').all(cutoff)).map((r) => Number(r.id))
    for (let i = 0; i < candidates.length; i += 200) {
      const part = candidates.slice(i, i + 200)
      const acts = await lastActivity(db, part)
      for (const id of part) {
        const a = acts.get(id)
        if (!a || a.last >= cutoff || (await hasActiveTariff(db, id, today))) continue
        const r = await tryErase(id, SYSTEM_REQ, null, {
          reason: 'retention',
          detail: `удаление по сроку хранения: ${RETENTION_YEARS} года после последнего обращения`,
          stillDue: (tx) => retentionDue(tx, id, cutoff, today),
        })
        if (r) expired++
      }
    }
    // Записи NVizor Free без карточки клиента (задание сайта 2026-12-15, ADR-037): 3 года после выдачи отчёта (дата — меньшая из
    // «выдан» от приложения и времени записи в CRM: дата из будущего срок не продлевает). Запись с карточкой (тот же телефон)
    // уходит вместе с карточкой. Каждая — своей транзакцией с перепроверкой под блокировкой, с актом.
    let freeExpired = 0
    try {
      freeExpired = await expireFreeRecords(today)
    } catch (err) {
      failed++
      app.log?.error?.({ code: err.code }, 'retention: nvizor free records cleanup failed')
    }
    // Акты и запросы ПДн старше 3 лет (ADR-036): акт — с даты уничтожения, запрос — с даты удаления данных или ответа.
    let acts = 0
    let requests = 0
    try {
      ({ acts, requests } = await expireActsAndRequests({ db, withMutation, now, cutoff }))
    } catch (err) {
      failed++
      app.log?.error?.({ code: err.code }, 'retention: acts and requests cleanup failed')
    }
    if (anonymized || expired || freeExpired || failed || acts || requests) app.log?.info?.({ anonymized, expired, freeExpired, failed, acts, requests }, 'retention sweep')
    return { anonymized, expired, freeExpired, failed, acts, requests }
  }

  /** Ключи телефонов всех карточек (кроме обезличенных): запись NVizor Free с таким ключом живёт вместе с карточкой. */
  async function contactPhoneKeys(q) {
    const keys = new Set()
    for (const r of await q.prepare("SELECT phone FROM contacts WHERE phone <> '' AND anonymized_at IS NULL").all()) {
      const k = nvizorPhoneKey(r.phone)
      if (k) keys.add(k)
    }
    return keys
  }

  /** Срок записей NVizor Free без карточки (FREE_KEEP_YEARS после выдачи отчёта). Возвращает число удалённых. */
  async function expireFreeRecords(today) {
    const cutoff = `${Number(today.slice(0, 4)) - FREE_KEEP_YEARS}${today.slice(4, 10)}`
    const keys = await contactPhoneKeys(db)
    const due = (await db.prepare('SELECT id, phone_key, used_at, created_at FROM nvizor_free_reports ORDER BY id').all())
      .filter((r) => freeRecordDate(r) < cutoff && !(r.phone_key && keys.has(r.phone_key)))
    let n = 0
    for (const { id } of due) {
      await withMutation(async (tx) => {
        const row = await tx.prepare('SELECT * FROM nvizor_free_reports WHERE id = ? FOR UPDATE').get(id)
        if (!row || freeRecordDate(row) >= cutoff) return
        if (row.phone_key && (await contactPhoneKeys(tx)).has(row.phone_key)) return
        const ts = now()
        const actId = await destroyFreeRecord(tx, { row, reason: 'free_retention', ts, actDate: mskToday() })
        const text = `удаление записи NVizor Free по сроку хранения: ${FREE_KEEP_YEARS} года после выдачи отчёта; акт № ${actId}`
        const entry = await audit(SYSTEM_REQ, 'delete', 'nvizor_free_reports', null, text, tx)
        await appendActLog(tx, actId, actLogEntry(SYSTEM_REQ, 'удаление записи NVizor Free', text, entry?.at || ts), ts)
        n++
      })
    }
    return n
  }
  app.decorate('runRetentionSweep', runRetentionSweep)
  app.decorate('lastActivity', lastActivity)

  // ---------- акты об уничтожении (ADR-036) ----------
  const parseCards = (s) => { try { const v = JSON.parse(s || '[]'); return Array.isArray(v) ? v : [] } catch { return [] } }

  /**
   * Повтор удалений после восстановления базы (импорт JSON или бэкап Timeweb): карточка из акта с тем же номером и тем же
   * временем создания — та самая, что уже удалена, её удаляем снова (суточный акт «повторное уничтожение»). Запрос из акта
   * с тем же номером и временем создания, вернувшийся неисполненным, — отмечаем исполненным, как было. Только числа в лог.
   */
  async function replayErasures() {
    const acts = await db.prepare('SELECT id, cards, pd_request_id, pd_request_created_at, created_at FROM destruction_acts ORDER BY id').all()
    const cards = new Map()
    for (const a of acts) for (const c of parseCards(a.cards)) if (!c?.kind && Number.isInteger(c?.id) && c.created_at) cards.set(c.id, c.created_at)
    let contacts = 0
    let requests = 0
    let failed = 0
    const ids = [...cards.keys()]
    for (let i = 0; i < ids.length; i += 200) {
      const part = ids.slice(i, i + 200)
      const rows = await db.prepare(`SELECT id, created_at FROM contacts WHERE id IN (${part.map(() => '?').join(',')})`).all(...part)
      for (const r of rows) {
        const id = Number(r.id)
        if (r.created_at !== cards.get(id)) continue
        try {
          const res = await eraseContact(id, SYSTEM_REQ, null, {
            reason: 'restore',
            detail: 'повторное удаление после восстановления базы из копии',
            stillDue: async (tx, c) => c.created_at === cards.get(Number(c.id)),
          })
          if (res) contacts++
        } catch (err) {
          failed++
          app.log?.error?.({ code: err.code }, 'replay erase failed')
        }
      }
    }
    for (const a of acts) {
      if (!a.pd_request_id || !a.pd_request_created_at) continue
      await withMutation(async (tx) => {
        const r = await tx.prepare('SELECT id, created_at, erased_at FROM pd_requests WHERE id = ? FOR UPDATE').get(a.pd_request_id)
        if (!r || r.erased_at || r.created_at !== a.pd_request_created_at) return
        await tx.prepare(`UPDATE pd_requests SET status = 'done', outcome = 'erased', note = '', contact_id = NULL, erased_at = ?,
          resolved_at = COALESCE(resolved_at, ?), updated_at = ? WHERE id = ?`).run(a.created_at, a.created_at, now(), r.id)
        requests++
      })
    }
    // Привязки входа и записи NVizor Free из актов (ADR-037): та же строка (номер И время создания) вернулась — удаляем снова.
    let bindings = 0
    let free = 0
    let dealsReplayed = 0
    for (const a of acts) {
      for (const c of parseCards(a.cards)) {
        try {
          if (c?.kind === 'binding' && Number.isInteger(c.identity_id) && c.identity_created_at) {
            await withMutation(async (tx) => {
              const r = await tx.prepare('SELECT id, contact_id, created_at FROM client_identities WHERE id = ? FOR UPDATE').get(c.identity_id)
              if (!r || r.created_at !== c.identity_created_at) return
              const ts = now()
              const res = await destroyBindings(tx, { contactId: r.contact_id, ids: [Number(r.id)], reason: 'restore', ts, actDate: mskToday() })
              if (!res.removed) return
              await closeBindingConsents(tx, r.contact_id, ts)
              const text = `повторное удаление привязки входа после восстановления базы из копии; акт № ${res.actId}`
              const entry = await audit(SYSTEM_REQ, 'delete', 'client_identities', null, text, tx, r.contact_id)
              await appendActLog(tx, res.actId, actLogEntry(SYSTEM_REQ, 'удаление привязки входа', text, entry?.at || ts), ts)
              bindings++
            })
          } else if (c?.kind === 'free' && Number.isInteger(c.id) && c.created_at) {
            await withMutation(async (tx) => {
              const row = await tx.prepare('SELECT * FROM nvizor_free_reports WHERE id = ? FOR UPDATE').get(c.id)
              if (!row || row.created_at !== c.created_at) return
              const ts = now()
              const actId = await destroyFreeRecord(tx, { row, reason: 'restore', ts, actDate: mskToday() })
              const text = `повторное удаление записи NVizor Free после восстановления базы из копии; акт № ${actId}`
              const entry = await audit(SYSTEM_REQ, 'delete', 'nvizor_free_reports', null, text, tx)
              await appendActLog(tx, actId, actLogEntry(SYSTEM_REQ, 'удаление записи NVizor Free', text, entry?.at || ts), ts)
              free++
            })
          } else if (c?.kind === 'deal' && Number.isInteger(c.id) && c.created_at) {
            // Сделка, удалённая сотрудником (ADR-038), вернулась с восстановлением — та же (номер И время создания) удаляется снова.
            await withMutation(async (tx) => {
              const d = await tx.prepare('SELECT id, contact_id, created_at FROM deals WHERE id = ? FOR UPDATE').get(c.id)
              if (!d || d.created_at !== c.created_at) return
              const ts = now()
              const photos = Number((await tx.prepare('SELECT COUNT(*) AS n FROM lead_photos WHERE deal_id = ?').get(d.id))?.n ?? 0)
              const categories = dealCategories({ photos })
              const owner = d.contact_id ? await tx.prepare('SELECT created_at FROM contacts WHERE id = ?').get(d.contact_id) : null
              const actId = await recordDestruction(tx, {
                reason: 'restore', actDate: mskToday(), ts, categories, systems: photos ? [SYSTEM_CRM, SYSTEM_S3] : [SYSTEM_CRM],
                item: { kind: 'deal', id: Number(d.id), created_at: d.created_at, contact_id: d.contact_id ?? null,
                  contact_created_at: owner?.created_at ?? null, erased_at: ts, categories },
              })
              await purgeDealRows(tx, d.id)
              const text = `повторное удаление сделки после восстановления базы из копии; акт № ${actId}`
              const entry = await audit(SYSTEM_REQ, 'delete', 'deals', d.id, text, tx, d.contact_id ?? null)
              await appendActLog(tx, actId, actLogEntry(SYSTEM_REQ, 'удаление сделки', text, entry?.at || ts), ts)
              dealsReplayed++
            })
          }
        } catch (err) {
          failed++
          app.log?.error?.({ code: err.code }, 'replay erase failed')
        }
      }
    }
    await withMutation((tx) => ensureSignTasks(tx, now()))
    if (contacts || requests || bindings || free || dealsReplayed || failed) app.log?.info?.({ contacts, requests, bindings, free, deals: dealsReplayed, failed }, 'erasures replayed')
    return { contacts, requests, bindings, free, deals: dealsReplayed, failed }
  }
  app.decorate('replayErasures', replayErasures)

  /** Старт (server/index.js): акты из копий в S3 → акты задним числом → повтор удалений. Сбой одного шага не держит другие. */
  app.decorate('actsStartup', async () => {
    const out = { restored: 0, backfilled: 0, replayed: null }
    try {
      out.restored = await restoreActsFromStorage({ db, s3, withMutation, now, log: app.log, resync: () => resyncIdentitySequence(db.pool, 'destruction_acts') })
    } catch (err) { app.log?.error?.({ code: err?.code }, 'acts: restore from storage failed') }
    try {
      out.backfilled = await backfillActs({ db, withMutation, now, cutoff: retentionCutoff(mskToday()) })
    } catch (err) { app.log?.error?.({ code: err?.code }, 'acts: backfill failed') }
    try { out.replayed = await replayErasures() } catch (err) { app.log?.error?.({ code: err?.code }, 'acts: replay failed') }
    return out
  })
  app.decorate('actsBackup', () => backupActs({ db, s3, now, log: app.log }))

  app.get('/api/crm/acts', async (req, reply) => {
    if (req.user.role !== 'admin') return reply.code(403).send({ error: 'admin_only' })
    const settings = await loadSettings(db)
    const users = await loadActUsers(db)
    const rows = await db.prepare('SELECT * FROM destruction_acts ORDER BY id DESC LIMIT 500').all()
    return {
      items: rows.map((r) => actView(r, settings, users)),
      signMethods: ACT_SIGN_METHODS,
      signerReady: Boolean(settings['act.operator'] && settings['act.address'] && settings['act.processor'] && settings['act.signer_name'] && settings['act.signer_position']),
      storage: Boolean(s3?.configured),
    }
  })

  app.get('/api/crm/acts/:id', async (req, reply) => {
    if (req.user.role !== 'admin') return reply.code(403).send({ error: 'admin_only' })
    const id = Number(req.params.id)
    if (!Number.isInteger(id)) return reply.code(400).send({ error: 'bad_id' })
    const row = await db.prepare('SELECT * FROM destruction_acts WHERE id = ?').get(id)
    if (!row) return reply.code(404).send({ error: 'not_found' })
    return { item: actView(row, await loadSettings(db), await loadActUsers(db)), signMethods: ACT_SIGN_METHODS }
  })

  app.post('/api/crm/acts/:id/sign', async (req, reply) => {
    if (req.user.role !== 'admin') return reply.code(403).send({ error: 'admin_only' })
    const id = Number(req.params.id)
    if (!Number.isInteger(id)) return reply.code(400).send({ error: 'bad_id' })
    const method = String(req.body?.method || '')
    let result
    await withMutation(async (tx) => {
      result = await signAct(tx, id, method, req.user, await loadSettings(tx), now())
      if (result.ok) await audit(req, 'sign', 'destruction_acts', id, `акт подписан ${ACT_SIGN_METHODS[method]}`, tx)
    })
    if (result.error) return reply.code(result.error === 'not_found' ? 404 : result.error === 'already_signed' ? 409 : 400).send({ error: result.error })
    return { ok: true }
  })

  // Версии объектов в бакете (вопрос сайта 1, ADR-036): пока они не включены, удалённый файл не остаётся в бакете старой версией.
  app.get('/api/crm/storage/versioning', async (req, reply) => {
    if (req.user.role !== 'admin') return reply.code(403).send({ error: 'admin_only' })
    if (!s3?.configured || typeof s3.getVersioning !== 'function') return { configured: false, status: null }
    try {
      return { configured: true, status: await s3.getVersioning() }
    } catch (err) {
      return { configured: true, status: null, error: String(err?.code || 'error') }
    }
  })

  app.get('/api/crm/pd-requests', async (req) => {
    const status = trim(req.query?.status, 20)
    const where = PD_STATUSES.includes(status) ? 'WHERE r.status = ?' : ''
    const args = where ? [status] : []
    const items = await db
      .prepare(`SELECT r.*, c.name contact_name, c.anonymized_at, p.display_name project_name, p.slug project_slug, u.name verified_by_name
        FROM pd_requests r
        LEFT JOIN contacts c ON c.id = r.contact_id
        LEFT JOIN projects p ON p.id = r.project_id
        LEFT JOIN users u ON u.id = r.verified_by
        ${where} ORDER BY r.status IN ('new', 'pending_unverified') DESC, r.due_date, r.id DESC LIMIT 500`)
      .all(...args)
    // Сколько записей NVizor Free привязано к запросу (ADR-038): для строки «записи NVizor Free: N».
    for (const r of items) {
      if (r.free_phone) r.free_count = Number((await db.prepare('SELECT COUNT(*) AS n FROM nvizor_free_reports WHERE phone_key = ?').get(r.free_phone))?.n ?? 0)
    }
    return { items, kinds: PD_REQUEST_KINDS, verifyMethods: PD_VERIFY_METHODS, outcomes: PD_OUTCOMES, today: mskToday() }
  })

  app.post('/api/crm/pd-requests', async (req, reply) => {
    const b = req.body ?? {}
    const kind = PD_REQUEST_KINDS[b.kind] ? b.kind : 'delete'
    const requester = trim(b.requester, 300)
    const contactId = b.contact_id === undefined || b.contact_id === null || b.contact_id === '' ? null : Number(b.contact_id)
    if (contactId !== null && !Number.isInteger(contactId)) return reply.code(400).send({ error: 'bad_input' })
    if (!requester && contactId === null) return reply.code(400).send({ error: 'bad_input' })
    const fallbackProject = (await resolveProjectId(b.project)) || DEFAULT_PROJECT_ID
    const dueDate = addWorkdays(mskToday())
    const ts = now()

    // ПОД БАРЬЕРОМ и одной транзакцией — последний путь, который этого не делал
    // (найден red team), и худший из возможных: строка рождается СРАЗУ подтверждённой
    // (`verified_at` в том же INSERT), потому что ручной ввод сотрудником уже означает
    // состоявшийся разговор. Значит одного последующего `PATCH {erase:true}`
    // достаточно, чтобы необратимо стереть того, кто носит этот id. Читая контакт через
    // пул, обработчик определял «кого именно» ДО барьера, а записывал после: во время
    // восстановления дампа запрос привязался бы к человеку, которого под этим номером
    // уже нет, — и стёрли бы того, кто под ним появился.
    let badReference = false
    const created = await withMutation(async (tx) => {
      let projectId = fallbackProject
      if (contactId !== null) {
        // FOR UPDATE: контакт не должен уехать в другой проект (или исчезнуть) между
        // этой проверкой и записью — тот же приём, что в PATCH {erase:true}.
        const owner = await tx.prepare('SELECT project_id FROM contacts WHERE id = ? FOR UPDATE').get(contactId)
        if (!owner) { badReference = true; return null }
        projectId = owner.project_id
      }
      // verified_at сразу — ручной ввод сотрудником уже подтверждён самим фактом
      // разговора/переписки, вторично верифицировать в интерфейсе нечего.
      const info = await tx.prepare(`INSERT INTO pd_requests (contact_id, kind, requester, note, source, project_id, due_date, verified_at, verified_by, verified_method, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`)
        .run(contactId, kind, requester, trim(b.note, 1000), 'manual', projectId, dueDate, ts, req.user.id, 'manual', ts, ts)
      await audit(req, 'create', 'pd_requests', info.lastInsertRowid, kind, tx)
      return info.lastInsertRowid
    })
    if (badReference) return reply.code(400).send({ error: 'bad_reference' })
    return { ok: true, id: created, due_date: dueDate }
  })

  app.patch('/api/crm/pd-requests/:id', async (req, reply) => {
    const id = Number(req.params.id)
    if (!Number.isInteger(id)) return reply.code(400).send({ error: 'bad_input' })
    const b = req.body ?? {}
    const ts = now()

    // Проверки, НЕ зависящие от состояния строки (роль и форма тела) — до транзакции:
    // держать под блокировкой то, что можно отвергнуть сразу, незачем.
    //
    // Обезличивание — необратимо и по чувствительности сравнимо с прямым
    // POST /api/crm/contacts/:id/erase, у которого уже есть admin_only.
    // У ЭТОГО пути такой проверки не было вообще — независимая проверка нашла
    // прямой обход: участник (не admin) мог сам подтвердить личность запроса и
    // тем же PATCH обезличить контакт.
    // Обезличивания больше нет (ADR-035): старая вкладка с кнопкой «Обезличить» не должна ни закрыть запрос без
    // исполнения, ни удалить карточку под чужим текстом подтверждения («сделка останется»). Отказ — перезагрузить страницу.
    if (b.anonymize !== undefined) return reply.code(400).send({ error: 'anonymize_removed' })
    if (b.erase === true && req.user.role !== 'admin') return reply.code(403).send({ error: 'admin_only' })
    if (b.status !== undefined && !PD_STATUSES.includes(b.status)) return reply.code(400).send({ error: 'bad_input' })
    if (b.outcome !== undefined && b.outcome !== '' && !Object.hasOwn(PD_OUTCOMES, String(b.outcome))) return reply.code(400).send({ error: 'bad_outcome' })

    // Отказ валидации ВНУТРИ транзакции — исключением, а не return: так транзакция
    // гарантированно откатывается, даже если в будущем перед проверкой появится
    // мутация. Код и тело ответа едут на самой ошибке.
    const fail = (code, body) => {
      const err = new Error('pd_request_patch_rejected')
      err.pdFail = { code, body }
      throw err
    }

    let erased = null
    try {
    await withMutation(async (tx) => {
    // Строка читается ВНУТРИ транзакции и БЛОКИРУЕТСЯ (FOR UPDATE) — вся валидация
    // ниже смотрит на состояние, которое до конца транзакции никто не изменит.
    // Раньше строка читалась до транзакции, обычным SELECT, и вся защита
    // verified_at/contactChanged держалась на допущении, что снимок консистентен.
    // С асинхронным pg это неверно, и допущение ломалось так (найдено ревью):
    // два PATCH читают ОДИН снимок, где verified_at ещё NULL; первый — {status:'new'}
    // (сотрудник подтвердил личность по контакту A), второй — {contact_id: B}.
    // У второго invalidatesVerification = false, ведь в его снимке верификации ещё
    // нет и аннулировать нечего. Он коммитит привязку к B, затем первый коммитит
    // verified_at. Итог: запрос привязан к B и помечен подтверждённым, хотя
    // подтверждали A — и следующий {erase:true} необратимо стирает НЕ ТОГО
    // человека, пройдя все три гейта законно.
    const row = await tx.prepare('SELECT * FROM pd_requests WHERE id = ? FOR UPDATE').get(id)
    if (!row) fail(404, { error: 'not_found' })

    // Сначала ВСЯ валидация, ни одной записи в БД — только потом мутации той же
    // транзакцией (обход, который на этом настоял: {status:'new', erase:true}
    // одним PATCH иначе успевал записать status ДО того, как erase его проверит).
    let contactId = row.contact_id
    let contactChanged = false
    if (b.contact_id !== undefined) {
      contactId = b.contact_id === null || b.contact_id === '' ? null : Number(b.contact_id)
      if (contactId !== null) {
        // ВНУТРИ проекта запроса, не просто «существует» — независимая проверка
        // нашла: без этого запрос из одного бизнеса можно привязать к контакту
        // ДРУГОГО (Лаб ИИ ↔ Визор), «подтвердить» и в итоге обезличить чужого
        // человека. Та же граница, что уже применена к автопоиску контакта выше
        // (ADR-014) и должна была быть здесь с самого начала этого эндпоинта.
        const target = await tx.prepare('SELECT project_id FROM contacts WHERE id = ?').get(contactId)
        if (!target || target.project_id !== row.project_id) fail(400, { error: 'bad_reference' })
      }
      contactChanged = contactId !== row.contact_id
    }
    // Записи NVizor Free без карточки (ADR-038, задание сайта 2026-12-16): человек, у которого в CRM нет карточки, а есть только
    // записи бесплатной проверки. Привязка — по ключу телефона (nvizorPhoneKey), только в запросе проекта Визора, только если
    // записи с этим телефоном есть и карточки с ним нет (иначе записи живут и удаляются с карточкой — привяжите карточку).
    // Карточка и записи NVizor в одном запросе не сочетаются: удаление идёт либо одним путём, либо другим.
    let freePhone = String(row.free_phone || '')
    let freeChanged = false
    if (b.free_phone !== undefined) {
      const raw = b.free_phone === null ? '' : String(b.free_phone)
      freePhone = raw.trim() ? nvizorPhoneKey(raw) : ''
      if (raw.trim() && !freePhone) fail(400, { error: 'bad_phone' })
      if (freePhone) {
        if (row.project_id !== (await resolveProjectId('nevarium-vizor'))) fail(400, { error: 'free_wrong_project' })
        const n = Number((await tx.prepare('SELECT COUNT(*) AS n FROM nvizor_free_reports WHERE phone_key = ?').get(freePhone))?.n ?? 0)
        if (!n) fail(400, { error: 'no_free_records' })
        if ((await contactPhoneKeys(tx)).has(freePhone)) fail(400, { error: 'free_has_card' })
      }
      freeChanged = freePhone !== String(row.free_phone || '')
    }
    if (contactId && freePhone) fail(400, { error: 'contact_and_free' })
    // Сменили, о ком запрос (карточка или телефон записей NVizor), — прежнее подтверждение личности было про другого.
    const targetChanged = contactChanged || freeChanged
    // done/erase сверяются с `row.verified_at` — фактом, который НЕЛЬЗЯ обнулить
    // никаким последующим PATCH статуса, а не с текущим `status`. Независимая
    // проверка нашла обход прежней версии (гейт «status ≠ pending_unverified»):
    // 'rejected' достижим БЕЗ верификации (отказ ничего не раскрывает, поэтому
    // разрешён), но сам по себе снимает pending_unverified — PATCH1 {status:
    // 'rejected'}, PATCH2 {erase:true} проходил ЛОЖНО. verified_at выставляется
    // РОВНО один раз — при явном переходе pending_unverified → new (см. ниже).
    //
    // НО verified_at подтверждает личность ПРО КОНКРЕТНЫЙ contact_id, а не вообще:
    // если contact_id меняют В ЭТОМ ЖЕ запросе (contactChanged), старая верификация
    // была про ДРУГОГО человека — независимая проверка поймала именно это: привязать
    // «проверенный» запрос к чужому контакту и тут же обезличить его одним PATCH.
    if (b.status === 'done' && (targetChanged || !row.verified_at)) fail(400, { error: 'not_verified' })
    // «Подтвердить личность» (переход в new из pending_unverified) без привязанного
    // контакта бессмысленен и опасен: подтверждать личность полагается по каналу ИЗ
    // КАРТОЧКИ в CRM, а без contactId такой карточки просто нет. Отклонить (rejected)
    // без контакта по-прежнему можно — отказ ничего не раскрывает.
    //
    // effectiveStatus, а не row.status напрямую: смена контакта (relink) сбрасывает
    // верификацию УЖЕ В ЭТОМ ЖЕ запросе (см. мутацию ниже) — без этого учёта
    // {contact_id: новый, status: 'new'} одним PATCH проходил бы валидацию (row.status
    // мог быть 'new' ДО этого запроса, не 'pending_unverified'), записывал бы status='new',
    // но verified_at остался бы NULL: снаружи выглядит «в порядке», а через интерфейс
    // не исполнить никогда — независимая проверка поймала эту дыру. С effectiveStatus
    // relink+verify одним запросом становится тем же легитимным действием, что и
    // самая первая привязка контакта («привязать и тут же подтвердить — можно»).
    const invalidatesVerification = targetChanged && Boolean(row.verified_at)
    const effectiveStatus = invalidatesVerification ? 'pending_unverified' : row.status
    const verifying = b.status === 'new' && effectiveStatus === 'pending_unverified'
    if (verifying && !contactId && !freePhone) fail(400, { error: 'no_contact' })
    // Без карточки подтверждают по телефону записи NVizor (другого контакта у CRM нет): звонком или сообщением, не почтой.
    if (verifying && !contactId && freePhone && !['call', 'message'].includes(String(b.verify_method))) fail(400, { error: 'verify_method_required' })
    // Обезличивание — только по явному запросу и только для «удалить»/«прекратить»:
    // на «узнать, какие данные есть» стирать ничего не надо. pending_unverified:
    // публичная форма не подтверждает личность отправителя — им может быть кто
    // угодно, знающий контакт жертвы (ADR-015, сценарий атаки в ТЗ сайта: чужой
    // email/телефон + kind=delete по умолчанию).
    if (b.erase === true) {
      if (targetChanged || !row.verified_at) fail(400, { error: 'not_verified' })
      if (!contactId && !freePhone) fail(400, { error: 'no_contact' })
      if (!['delete', 'stop'].includes(row.kind)) fail(400, { error: 'kind_not_erasable' })
    }
    // Подтверждение личности обязано сказать, КАК его получили — иначе отметка
    // «подтверждено» ничем не отличается от нажатой по ошибке кнопки.
    if (verifying && !Object.hasOwn(PD_VERIFY_METHODS, String(b.verify_method))) fail(400, { error: 'verify_method_required' })
    // Проект контакта перепроверяется ЗАНОВО и ПОД БЛОКИРОВКОЙ — на каждом опасном
    // действии, а не только при смене привязки. Независимая проверка нашла дыру:
    // раньше границу проекта стерегла единственная проверка на пути relink, а контакт
    // после этого можно перенести в другой проект обычным PATCH (такая возможность
    // есть и покрыта тестом). Тогда подтверждённый запрос «Лаб ИИ» продолжал указывать
    // на контакт, уехавший в «Визор», и обезличивание необратимо стирало человека
    // ЧУЖОГО бизнеса — ровно то, ради предотвращения чего эта граница и заведена.
    // FOR UPDATE держит контакт до конца транзакции: перенести его «прямо сейчас»,
    // между проверкой и стиранием, тоже не выйдет.
    if ((b.erase === true || verifying) && contactId) {
      const target = await tx.prepare('SELECT project_id FROM contacts WHERE id = ? FOR UPDATE').get(contactId)
      if (!target || target.project_id !== row.project_id) fail(400, { error: 'bad_reference' })
    }

    // ---- мутации: та же транзакция, та же заблокированная строка ----
      if (b.contact_id !== undefined) {
        await tx.prepare('UPDATE pd_requests SET contact_id = ?, updated_at = ? WHERE id = ?').run(contactId, ts, id)
        // Смена привязки аннулирует прежнюю верификацию — та подтверждала личность
        // про СТАРЫЙ контакт, а не про нового. Первичная привязка (row.contact_id
        // был NULL) не аннулирует ничего — верифицировать было ещё нечего.
        if (contactChanged && row.verified_at) {
          await tx.prepare("UPDATE pd_requests SET verified_at = NULL, verified_by = NULL, verified_method = '', status = 'pending_unverified' WHERE id = ?").run(id)
        }
      }
      if (b.free_phone !== undefined) {
        await tx.prepare('UPDATE pd_requests SET free_phone = ?, updated_at = ? WHERE id = ?').run(freePhone, ts, id)
        if (freeChanged && row.verified_at) {
          await tx.prepare("UPDATE pd_requests SET verified_at = NULL, verified_by = NULL, verified_method = '', status = 'pending_unverified' WHERE id = ?").run(id)
        }
      }
      if (b.note !== undefined) await tx.prepare('UPDATE pd_requests SET note = ?, updated_at = ? WHERE id = ?').run(trim(b.note, 1000), ts, id)
      if (b.outcome !== undefined) await tx.prepare('UPDATE pd_requests SET outcome = ?, updated_at = ? WHERE id = ?').run(String(b.outcome), ts, id)
      if (b.status !== undefined) {
        const unresolved = b.status === 'new' || b.status === 'pending_unverified'
        await tx.prepare('UPDATE pd_requests SET status = ?, resolved_at = ?, resolved_by = ?, updated_at = ? WHERE id = ?')
          .run(b.status, unresolved ? null : ts, unresolved ? null : req.user.id, ts, id)
        // Закрыт — свободный текст стирается (ADR-036): остаются вид, итог, контакт заявителя, отметка о подтверждении.
        // Телефон записей NVizor — тоже (ADR-038): что именно удалено, записано в акте.
        if (!unresolved) await tx.prepare("UPDATE pd_requests SET note = '', free_phone = '' WHERE id = ?").run(id)
        else await tx.prepare("UPDATE pd_requests SET outcome = '' WHERE id = ?").run(id)
        if (verifying) await tx.prepare('UPDATE pd_requests SET verified_at = ?, verified_by = ?, verified_method = ? WHERE id = ?').run(ts, req.user.id, b.verify_method, id)
        await audit(req, 'update', 'pd_requests', id, verifying ? `статус: ${b.status} · личность подтверждена: ${PD_VERIFY_METHODS[b.verify_method]}` : `статус: ${b.status}`, tx)
      }
      // eraseContact получает tx (parentTx) — удаление карточки и остальные мутации
      // этого PATCH обязаны быть одной атомарной операцией (см. комментарий выше о
      // {status:'new', erase:true} одним запросом). Запрос остаётся подтверждением
      // исполнения: contact_id обнуляет само удаление, здесь — отметка, когда удалено.
      if (b.erase === true && !contactId) {
        // Только записи NVizor Free (ADR-038): все записи с этим телефоном — с причиной запроса и одним актом запроса.
        // Карточка с этим телефоном могла появиться после привязки — тогда записи удаляются с ней, а не здесь.
        if ((await contactPhoneKeys(tx)).has(freePhone)) fail(400, { error: 'free_has_card' })
        const rows = await tx.prepare('SELECT * FROM nvizor_free_reports WHERE phone_key = ? ORDER BY id FOR UPDATE').all(freePhone)
        if (!rows.length) fail(400, { error: 'no_free_records' })
        const requester = String(row.requester || '').trim() || `+7${freePhone}`
        if (requester !== row.requester) await tx.prepare('UPDATE pd_requests SET requester = ? WHERE id = ?').run(requester, id)
        const reason = row.kind === 'stop' ? 'request_stop' : 'request_delete'
        let actId = null
        for (const r of rows) {
          actId = await destroyFreeRecord(tx, {
            row: r, reason, req, ts, actDate: mskToday(),
            pdRequest: actId ? null : { id, created_at: row.created_at, requester }, intoAct: actId,
          })
        }
        // В журнал — только число записей и номер акта (как при удалении сотрудником); номера записей — в выгрузке акта.
        const entry = await audit(req, 'delete', 'nvizor_free_reports', null, `удаление записей NVizor Free по запросу ПДн; записей: ${rows.length}; акт № ${actId}`, tx)
        const full = `удаление по запросу ПДн № ${id}: ${rows.map((r) => `запись CRM № ${r.id} (record ${r.record_id})`).join(', ')}; акт № ${actId}`
        await appendActLog(tx, actId, actLogEntry(req, 'удаление записей NVizor Free', full, entry?.at || ts), ts)
        await tx.prepare("UPDATE pd_requests SET erased_at = ?, outcome = 'erased', note = '', free_phone = '', updated_at = ? WHERE id = ?").run(ts, ts, id)
        erased = { actId }
      } else if (b.erase === true) {
        // Контакт заявителя — в запрос до удаления, если его там нет: акт называет человека по нему (ADR-036).
        const card = await tx.prepare('SELECT phone, email, messenger FROM contacts WHERE id = ?').get(contactId)
        const requester = String(row.requester || '').trim() || contactOfCard(card)
        if (requester !== row.requester) await tx.prepare('UPDATE pd_requests SET requester = ? WHERE id = ?').run(requester, id)
        erased = await eraseContact(contactId, req, tx, {
          reason: row.kind === 'stop' ? 'request_stop' : 'request_delete',
          pdRequest: { id, created_at: row.created_at, requester },
        })
        if (erased) await tx.prepare("UPDATE pd_requests SET erased_at = ?, outcome = 'erased', note = '', updated_at = ? WHERE id = ?").run(ts, ts, id)
      }
    })
    } catch (err) {
      // Отказ валидации (fail выше) — штатный ответ, транзакция уже откачена.
      // Любая другая ошибка — настоящая, пробрасываем как раньше.
      if (err.pdFail) return reply.code(err.pdFail.code).send(err.pdFail.body)
      throw err
    }
    return { ok: true, erased: Boolean(erased), actId: erased?.actId ?? null }
  })

  // Удаление по требованию прямо из карточки (ADR-035; было «Обезличить»): удаляет и карточку со сделками — сделки уходят
  // в сводку. Только admin. Само заводит исполненный запрос субъекта (ADR-036): вид — удалить или отзыв согласия, контакт
  // заявителя — как он обратился (requester), без него — контакт из карточки; акт составляется по этому запросу.
  app.post('/api/crm/contacts/:id/erase', async (req, reply) => {
    if (req.user.role !== 'admin') return reply.code(403).send({ error: 'admin_only' })
    const id = Number(req.params.id)
    if (!Number.isInteger(id)) return reply.code(400).send({ error: 'bad_input' })
    const b = req.body ?? {}
    if (b.kind !== undefined && !['delete', 'stop'].includes(b.kind)) return reply.code(400).send({ error: 'bad_input' })
    const kind = b.kind === 'stop' ? 'stop' : 'delete'
    let result = null
    let requestId = null
    await withMutation(async (tx) => {
      const c = await tx.prepare('SELECT id, phone, email, messenger, project_id FROM contacts WHERE id = ? FOR UPDATE').get(id)
      if (!c) return
      const ts = now()
      const requester = trim(b.requester, 300) || contactOfCard(c)
      const info = await tx.prepare(`INSERT INTO pd_requests (contact_id, kind, status, requester, note, source, project_id, due_date, resolved_at,
        resolved_by, verified_at, verified_by, verified_method, outcome, created_at, updated_at)
        VALUES (?, ?, 'done', ?, '', 'manual', ?, ?, ?, ?, ?, ?, 'manual', 'erased', ?, ?) RETURNING id`)
        .run(c.id, kind, requester, c.project_id, addWorkdays(mskToday()), ts, req.user.id, ts, req.user.id, ts, ts)
      requestId = info.lastInsertRowid
      await audit(req, 'create', 'pd_requests', requestId, `${kind}: исполнен из карточки клиента`, tx)
      result = await eraseContact(id, req, tx, {
        reason: kind === 'stop' ? 'request_stop' : 'request_delete',
        pdRequest: { id: requestId, created_at: ts, requester },
      })
      await tx.prepare('UPDATE pd_requests SET erased_at = ?, updated_at = ? WHERE id = ?').run(ts, ts, requestId)
    })
    if (!result) return reply.code(404).send({ error: 'not_found' })
    return { ok: true, deals: result.deals, requestId, actId: result.actId }
  })

  // ---------- слияние дублей контактов ----------
  // Таблицы, где человек держится за contact_id: при слиянии всё это переезжает к основной карточке.
  // Добавил таблицу со ссылкой на контакт — допиши её сюда (иначе удаление лишней карточки упадёт на внешнем ключе
  // либо, у таблиц без FK, запись останется висеть на несуществующем id).
  const MERGE_TABLES = ['deals', 'tasks', 'interactions', 'winback_sequences', 'pd_requests', 'consents',
    'entitlements', 'entitlement_checks', 'client_links', 'client_identities', 'lead_intake', 'lead_photos',
    'upload_requests', 'upload_files', 'reports', 'client_emails']

  // Кандидаты в дубли для карточки — теми же правилами, что дедуп при приёме заявки (findExistingContact):
  // точное совпадение телефона (нормализованного), почты или ника, внутри проекта, мимо обезличенных. Только чтение.
  app.get('/api/crm/contacts/:id/duplicates', async (req, reply) => {
    if (req.user.role !== 'admin') return reply.code(403).send({ error: 'admin_only' })
    const id = Number(req.params.id)
    if (!Number.isInteger(id)) return reply.code(400).send({ error: 'bad_id' })
    const me = await db.prepare('SELECT id, project_id, phone, email, messenger, anonymized_at FROM contacts WHERE id = ?').get(id)
    if (!me) return reply.code(404).send({ error: 'not_found' })
    if (me.anonymized_at) return { items: [] }
    const myPhones = new Set([me.phone, me.messenger].map(phoneKeyIfPlausible).filter(Boolean))
    const myTexts = new Set([me.email, me.messenger].map((v) => String(v || '').trim().toLowerCase()).filter(Boolean))
    const rows = await db.prepare(`SELECT id, name, phone, email, messenger, archived, created_at
      FROM contacts WHERE project_id = ? AND anonymized_at IS NULL AND id <> ? ORDER BY id DESC`).all(me.project_id, id)
    const items = []
    for (const c of rows) {
      const reasons = []
      if ([c.phone, c.messenger].map(phoneKeyIfPlausible).some((k) => k && myPhones.has(k))) reasons.push('телефон')
      if ([c.email, c.messenger].some((v) => String(v || '').trim() && myTexts.has(String(v).trim().toLowerCase()))) reasons.push('почта или ник')
      if (reasons.length) items.push({ ...c, reasons })
    }
    // Число сделок — отдельным запросом по найденным (коррелированный подзапрос на pg-mem не выполняется).
    if (items.length) {
      const marks = items.map(() => '?').join(',')
      const dealCounts = await db.prepare(`SELECT contact_id, COUNT(*) c FROM deals WHERE contact_id IN (${marks}) GROUP BY contact_id`).all(...items.map((c) => c.id))
      const byContact = new Map(dealCounts.map((r) => [r.contact_id, Number(r.c)]))
      for (const c of items) c.deals = byContact.get(c.id) ?? 0
    }
    return { items }
  })

  // Слить карточку `from_id` в карточку :id (остаётся :id). Необратимо — поэтому только admin и одна транзакция с блокировкой
  // обеих строк. Сделки, задачи, история, согласия, запросы ПДн, тарифы, ссылки и фото переезжают, лишняя карточка удаляется.
  app.post('/api/crm/contacts/:id/merge', async (req, reply) => {
    if (req.user.role !== 'admin') return reply.code(403).send({ error: 'admin_only' })
    const keepId = Number(req.params.id)
    const dropId = Number(req.body?.from_id)
    if (!Number.isInteger(keepId) || !Number.isInteger(dropId)) return reply.code(400).send({ error: 'bad_input' })
    if (keepId === dropId) return reply.code(400).send({ error: 'same_contact' })
    let refusal = null
    const moved = {}
    await withMutation(async (tx) => {
      // Обе строки под блокировкой, в порядке id (два одновременных слияния навстречу не зависнут).
      const rows = await tx.prepare('SELECT * FROM contacts WHERE id IN (?, ?) ORDER BY id FOR UPDATE').all(keepId, dropId)
      const keep = rows.find((r) => r.id === keepId)
      const drop = rows.find((r) => r.id === dropId)
      if (!keep || !drop) { refusal = [404, 'not_found']; return }
      if (keep.project_id !== drop.project_id) { refusal = [409, 'different_project']; return }
      if (keep.anonymized_at || drop.anonymized_at) { refusal = [409, 'anonymized']; return }
      // Телефон — единственное, что связывает человека с записями тарифа Free приложения NVizor (по номеру, без contact_id):
      // после слияния обезличивание знало бы только номер основной карточки. Разные номера — пусть админ уберёт лишний сам.
      const keepPhone = phoneKey(keep.phone)
      const dropPhone = phoneKey(drop.phone)
      if (keepPhone && dropPhone && keepPhone !== dropPhone) { refusal = [409, 'phones_differ']; return }

      // Поля: пустое у основной — заполняем из присоединяемой; разное непустое — остаётся основное, чужое значение
      // дописываем в заметку (ничего не теряем молча).
      const same = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase()
      const patch = {}
      const kept = []
      for (const [f, label] of [['company', 'компания'], ['phone', 'телефон'], ['email', 'почта'], ['messenger', 'мессенджер']]) {
        const a = String(keep[f] || '').trim()
        const b = String(drop[f] || '').trim()
        if (!b) continue
        if (!a) patch[f] = b
        else if (!same(a, b) && !(f === 'phone' && phoneKey(a) === phoneKey(b))) kept.push(`${label}: ${b}`)
      }
      if (!same(keep.name, drop.name)) kept.push(`имя: ${drop.name}`)
      const noteParts = [String(keep.note || '').trim()]
      if (String(drop.note || '').trim()) noteParts.push(`Из объединённой карточки #${dropId}: ${String(drop.note).trim()}`)
      if (kept.length) noteParts.push(`Другие данные объединённой карточки #${dropId} — ${kept.join('; ')}`)
      const ts = now()
      await tx.prepare(`UPDATE contacts SET company = ?, phone = ?, email = ?, messenger = ?, note = ?,
        archived = ?, suspicious = ?, email_opt_out = ?, no_contact = ?, updated_at = ? WHERE id = ?`)
        .run(patch.company ?? keep.company ?? '', patch.phone ?? keep.phone ?? '', patch.email ?? keep.email ?? '',
          patch.messenger ?? keep.messenger ?? '', noteParts.filter(Boolean).join('\n'),
          // в архиве остаётся, только если в архиве были обе; «подозрительный» — только если были обе;
          // отказ от писем — если отказалась хоть одна карточка (человек просил не писать — это нельзя потерять)
          keep.archived && drop.archived ? 1 : 0, keep.suspicious && drop.suspicious ? 1 : 0,
          Number(keep.email_opt_out) || Number(drop.email_opt_out) ? 1 : 0,
          // «просил не связываться» (ADR-038) — по тому же правилу: просьбу одной из карточек нельзя потерять при слиянии
          Number(keep.no_contact) || Number(drop.no_contact) ? 1 : 0, ts, keepId)

      // Записи журнала слитой карточки переходят к оставшейся (ADR-034) — ДО удаления дублей отчётов и привязок ниже: по
      // ним находятся записи, написанные до появления audit_log.contact_id. Иначе удаление оставшейся их бы не нашло.
      await moveContactAudit(tx, dropId, keepId)
      // Отчёт с тем же номером у обеих карточек: у reports уникальна пара (контакт, номер) — лишнюю копию убираем, объект в очередь.
      await tx.prepare('INSERT INTO photo_deletions (storage_key, created_at) SELECT storage_key, CAST(? AS TEXT) FROM reports WHERE contact_id = ? AND number IN (SELECT number FROM reports WHERE contact_id = ?)').run(ts, dropId, keepId)
      await tx.prepare('DELETE FROM reports WHERE contact_id = ? AND number IN (SELECT number FROM reports WHERE contact_id = ?)').run(dropId, keepId)
      // Вход через сторонний аккаунт (ADR-029): один аккаунт у провайдера на клиента. Если привязка есть у обеих карточек —
      // остаётся основная, присоединяемая снимается (слияние не блокируем); иначе она переезжает как есть.
      // Слепок согласия снятой привязки переезжает вместе с остальными согласиями, но с отметкой конца (задание сайта 2026-12-11).
      await tx.prepare(`UPDATE consents SET unlinked_at = ? WHERE contact_id = ? AND provider <> '' AND unlinked_at IS NULL
        AND provider IN (SELECT provider FROM client_identities WHERE contact_id = ?)`).run(ts, dropId, keepId)
      // Снятая привязка — уничтожение идентификатора аккаунта: с актом (ADR-037).
      for (const { provider } of await tx.prepare('SELECT DISTINCT provider FROM client_identities WHERE contact_id = ?').all(keepId)) {
        const res = await destroyBindings(tx, { contactId: dropId, provider, reason: 'binding_merge', req, ts, actDate: mskToday() })
        if (!res.removed) continue
        const text = `привязка ${PROVIDER_TITLES[provider] || provider} присоединяемой карточки снята при слиянии (у основной есть своя); акт № ${res.actId}`
        const entry = await audit(req, 'delete', 'client_identities', null, text, tx, keepId)
        await appendActLog(tx, res.actId, actLogEntry(req, 'удаление привязки входа', text, entry?.at || ts), ts)
      }
      for (const table of MERGE_TABLES) {
        const res = await tx.prepare(`UPDATE ${table} SET contact_id = ? WHERE contact_id = ?`).run(keepId, dropId)
        if (res?.changes) moved[table] = res.changes
      }
      // Переехавшие серии «вернуть клиента» не должны жить при отметке «просил не связываться» (ADR-038).
      if (Number(keep.no_contact) || Number(drop.no_contact)) await stopContactWinback(tx, keepId)
      await tx.prepare('DELETE FROM contacts WHERE id = ?').run(dropId)
      // В журнале — только номера и счётчики, без персональных данных.
      await audit(req, 'merge', 'contacts', keepId, `слита карточка #${dropId}: ${Object.entries(moved).map(([t, n]) => `${t} ${n}`).join(', ') || 'без связанных записей'}`, tx, keepId)
    })
    if (refusal) return reply.code(refusal[0]).send({ error: refusal[1] })
    return { ok: true, contact: await db.prepare('SELECT * FROM contacts WHERE id = ?').get(keepId), moved }
  })

  app.get('/api/crm/audit', async (req, reply) => {
    if (req.user.role !== 'admin') return reply.code(403).send({ error: 'admin_only' })
    const items = await db
      .prepare('SELECT * FROM audit_log ORDER BY id DESC LIMIT 300')
      .all()
    return { items }
  })

  // ---------- диагностика ----------
  app.get('/api/crm/diagnostics', async () => {
    const counts = await Promise.all(ENTITY_NAMES.map((n) => db.prepare(`SELECT COUNT(*) c FROM ${n}`).get()))
    const [tgPending, maxPending] = await Promise.all([
      db.prepare('SELECT COUNT(*) c FROM outbox WHERE tg_sent_at IS NULL').get(),
      db.prepare('SELECT COUNT(*) c FROM outbox WHERE max_sent_at IS NULL').get(),
    ])
    return {
      // PRAGMA user_version — SQLite-специфика, у Postgres нет миграционной истории:
      // schema.sql — одна цельная схема, применяется целиком и идемпотентно (план
      // перевода на pg, nevarium-lab#3). 11 — версия последней SQLite-миграции,
      // которой этот файл эквивалентен (см. docs/DECISIONS.md, ADR-015).
      schemaVersion: 11,
      counts: Object.fromEntries(ENTITY_NAMES.map((n, i) => [n, counts[i].c])),
      outboxPending: { tg: tgPending.c, max: maxPending.c },
      serverTimeMsk: mskToday(),
    }
  })

  // Режим приёма (ADR-026) — для плашки «Приём закрыт (стенд)» в «Настройках». Счётчик отказов — в памяти, с запуска процесса.
  app.get('/api/crm/intake', async () => intake.status())

  // Свой счётчик посещений (/nv.js, /api/collect) и отчёт «Аналитика» (ADR-027).
  registerAnalyticsRoutes(app, { db, audit, mskToday, hardRateLimited, projectByOrigin, resolveProjectId, paidStage: 'Оплачено' })

  // ---------- публичный приём лидов ----------
  // Единственная точка без авторизации, поэтому CORS ровно для неё и строго по
  // списку origins проектов (+ localhost в dev). Без этого браузер не даст сайтам
  // отправить форму на другой домен.
  async function leadOriginAllowed(origin) {
    const o = trim(origin, 200)
    if (!o) return false
    if (!secure && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(o)) return true
    if (intake.originEntry(o)) return true
    return Boolean(await projectByOrigin(o))
  }

  async function applyLeadCors(req, reply) {
    reply.header('vary', 'Origin')
    if (await leadOriginAllowed(req.headers.origin)) reply.header('access-control-allow-origin', req.headers.origin)
  }

  app.options('/api/leads', async (req, reply) => {
    if (!(await leadOriginAllowed(req.headers.origin))) return reply.header('vary', 'Origin').code(403).send()
    return reply
      .header('vary', 'Origin')
      .header('access-control-allow-origin', req.headers.origin)
      .header('access-control-allow-methods', 'POST, OPTIONS')
      .header('access-control-allow-headers', 'content-type, idempotency-key')
      .header('access-control-max-age', '86400')
      .code(204)
      .send()
  })

  /**
   * Телефон к сравнимому виду: только цифры, российская «восьмёрка» → 7,
   * дальше сравниваем последние 10 цифр. Так «+7 921 555-14-88», «89215551488»
   * и «921 5551488» опознаются как один номер.
   */
  function phoneKey(raw) {
    let d = String(raw || '').replace(/\D/g, '')
    if (d.length === 11 && d.startsWith('8')) d = '7' + d.slice(1)
    return d.length >= 10 ? d.slice(-10) : ''
  }

  /**
   * id осиротевших legacy-восстановлением строк consents (contact_id уже NULL —
   * ADR-015, раунд 17/18), принадлежащих человеку с любым из переданных
   * идентификаторов. ТЕМ ЖЕ способом сравнения, что и дедуп при приёме
   * (findExistingContact выше) — независимая проверка (раунд 25) поймала, что
   * eraseContact/DELETE-контакта раньше сравнивали requester ТОЧНОЙ строкой
   * (lower(requester) = lower(?)), а дедуп нормализует телефон через phoneKey —
   * «+7 921…» и «89215551488» для дедупа один номер, а для точного сравнения
   * строк — разные. Расхождение в форматах между тем, как телефон попал в
   * requester при первой отправке, и тем, как он лежит в восстановленном
   * контакте, позволяло осиротевшей строке пережить и анонимизацию, и удаление.
   * Перебор в JS — SQL не выражает нормализацию телефона без лишней колонки
   * (тот же приём и та же причина, что в findExistingContact).
   */
  // phoneKey — только для значений, которые в принципе МОГУТ быть телефоном: '@'
  // однозначно исключает и email, и мессенджер-хендл вида «@username». Независимая
  // проверка (раунд 26) поймала: без этой отсечки phoneKey(email) тоже возвращает
  // truthy-ключ, если в адресе случайно нашлась 10-значная цифровая
  // последовательность (например, «buyer1234567890@example.ru»), и совпадение по
  // этому ключу с ЧУЖИМ телефоном («+7 123 456-78-90» → тот же ключ) стирало бы
  // согласие СОВЕРШЕННО ДРУГОГО человека. Гвард нужен на ОБЕИХ сторонах сравнения —
  // и на переданном идентификаторе, и на requester кандидата.
  const phoneKeyIfPlausible = (s) => (s && !String(s).includes('@') ? phoneKey(s) : '')

  // queryable — db (по умолчанию, вне транзакции) или tx, когда вызывается из уже
  // открытой транзакции (DELETE /api/crm/contacts/:id, eraseContact) — искать и
  // потом удалять/обновлять кандидатов нужно на ОДНОМ соединении, иначе строка,
  // только что вставленная/изменённая в той же транзакции, может быть не видна
  // отдельному соединению до коммита.
  async function orphanedConsentIds(queryable, projectId, identifiers) {
    const candidates = await queryable.prepare('SELECT id, requester FROM consents WHERE contact_id IS NULL AND project_id = ?').all(projectId)
    const ids = new Set()
    for (const v of identifiers.filter(Boolean)) {
      const key = phoneKeyIfPlausible(v)
      for (const row of candidates) {
        const match = key ? phoneKeyIfPlausible(row.requester) === key : String(row.requester || '').toLowerCase() === String(v).toLowerCase()
        if (match) ids.add(row.id)
      }
    }
    return [...ids]
  }

  /**
   * Тот же человек уже писал? Ищем строго по точному совпадению контакта —
   * почта, телефон или ник. По имени НЕ ищем: «Иван» без фамилии есть у каждого,
   * и склеить двух разных клиентов хуже, чем завести им две карточки.
   *
   * Ищем только внутри проекта: Лаб ИИ и Визор — разные бизнесы, и один человек
   * может быть клиентом обоих независимо. Обезличенных пропускаем: они отозвали
   * согласие, и если пишут снова — это новое согласие и новая карточка (ADR-011).
   *
   * Перебор в JS, а не в SQL: нормализация телефона (phoneKey) — не выражается
   * запросом без отдельной нормализованной колонки. На Postgres это стало
   * выразимо (функциональный индекс по regexp_replace), но переносить логику в
   * SQL — отдельное решение со своей миграцией, а не часть перевода на pg:
   * контактов у малого бизнеса тысячи, не миллионы, текущий перебор приемлем.
   */
  /** `runner` — обязательно передавать `tx`, когда результат определяет, КУДА писать:
   * решение о дубле принимается по прочитанным строкам, и читать их надо по ту же
   * сторону барьера обслуживания, что и запись (см. withMutation). Иначе чтение
   * попадает на состояние ДО восстановления дампа, а запись — уже на восстановленные
   * строки с теми же id, то есть на другого человека. */
  async function findExistingContact(contactInfo, projectId, runner = db) {
    const raw = trim(contactInfo, 300).toLowerCase()
    if (!raw) return null
    // phoneKeyIfPlausible, не phoneKey: email с 10 цифрами подряд иначе совпал бы
    // с чужим телефоном (та же дыра, что закрыта в orphanedConsentIds, раунд 26).
    const key = phoneKeyIfPlausible(raw)
    const rows = await runner
      .prepare('SELECT id, name, email, phone, messenger, archived FROM contacts WHERE project_id = ? AND anonymized_at IS NULL ORDER BY id DESC')
      .all(projectId)
    return rows.find((c) => {
      if (key) return [c.phone, c.messenger].some((v) => phoneKey(v) === key)
      return [c.email, c.messenger].some((v) => String(v || '').toLowerCase() === raw)
    }) || null
  }

  // bodyLimit явно занижен относительно дефолта Fastify: публичный неаутентифицированный
  // эндпоинт, поля и так обрезаются trim()'ом при записи, но разбор тела (JSON.parse)
  // сам по себе стоит CPU/памяти ДО этого — с запасом хватает 64 КБ (transcript ≤ 4000
  // символов + остальные поля). НЕ трогает /api/crm/import — там нужен полный дамп базы.
  app.post('/api/leads', { bodyLimit: 65536 }, async (req, reply) => {
    await applyLeadCors(req, reply)
    const b = req.body ?? {}
    const requestId = idempotencyKey(req, b)
    // Claim-first (см. комментарий у idempotencyClaim выше) — застолбить ключ ДО
    // любой бизнес-логики. claim.claimed===false: либо чужая попытка с тем же
    // ключом уже завершилась (claim.statusCode не null — тот же самый ответ и
    // возвращаем), либо она ещё идёт/зависла (claim.statusCode===429 после
    // нескольких попыток дождаться — 429 у этого файла уже значит «не доставлено,
    // повторите тем же ключом», сайту не нужен новый контракт ответа).
    const claim = await idempotencyClaim('leads', requestId)
    if (!claim.claimed) return reply.code(claim.statusCode).send()
    try {
      if (hardRateLimited('leads', req.ip)) {
        // 429 обязан остаться повторяемым (см. комментарий у idempotencyFinish) —
        // не записываем терминальный код, освобождаем ключ для следующей попытки.
        await idempotencyAbandon(claim.id)
        return reply.code(429).send()
      }
      // ПОСЛЕ hardRateLimited (независимая проверка, раунд 27): уже заблокированный
      // по IP запрос не должен провоцировать даже эту (ограниченную по размеру)
      // запись в лог — лимитер обязан быть первым, что видит недоверенный запрос.
      warnUnknownFields('leads', b, LEAD_FIELDS)

      // honeypot: скрытое поле website видят только боты — молчаливый дроп. Отвечаем
      // КАК ПРИ УСПЕХЕ (иначе бот подберёт обход по коду ответа), но не сохраняем и
      // не уведомляем. IP-эвристика (leadSuspicious) остаётся отдельным мягким
      // сигналом — только буквальная ловушка даёт жёсткий дроп, честной заявке
      // с шумного IP терять данные нельзя (CGNAT).
      if (b.website) {
        await idempotencyFinish(claim.id, 204)
        return reply.code(204).send()
      }
      const suspicious = leadSuspicious(req.ip)
      const contactInfo = trim(b.contact, 300)
      const isChat = b.source === 'chat' || (!b.name && b.detail !== undefined)
      const name = trim(b.name, 200) || (contactInfo ? contactInfo.split(/[,;]/)[0].trim() : '') || 'Без имени'
      const title = isChat ? trim(b.task, 300) || 'Заявка из чата' : [trim(b.task, 200), b.scale ? `масштаб: ${trim(b.scale, 100)}` : ''].filter(Boolean).join(', ') || 'Заявка с сайта'
      // Форма сайта шлёт сводку мастера расчёта плюс комментарий — не помещались в 1000 (задание сайта Tectum 2026-11-19, ADR-032).
      const note = isChat ? trim(b.detail, 1000) : trim(b.note, LEAD_NOTE_MAX)
      // Второй контакт: почта рядом с телефоном в `contact` (необязательное поле `email`). В лог — только факт, не адрес (ПДн).
      const leadEmailIn = normalizeLeadEmail(b.email)
      if (leadEmailIn.warn) app.log?.warn?.({ field: 'email' }, 'lead: почта отброшена — не похожа на адрес')
      const leadEmail = leadEmailIn.email
      const leadEmailLine = leadEmail ? `E-mail: ${leadEmail}` : ''
      // Полная переписка с «Невой» — отдельной записью во взаимодействия, а не в note
      // сделки: так карточка сделки остаётся короткой сутью, а весь диалог всё равно
      // виден на карточке контакта. ПДн тут можно — CRM на РФ-сервере, доступ только у сотрудников.
      const transcript = isChat ? trim(b.transcript, 4000) : ''
      // Тариф и куда прислать счёт (задание сайта Визора 2026-10-16, часть А). Незнакомый
      // тариф — `unknown`, канал не из списка — поле отбрасывается; заявку принимаем всегда.
      // В лог — только код тарифа/канала, не сам контакт (ПДн).
      const leadPlan = normalizeLeadPlan(b.plan)
      if (leadPlan.warn) app.log?.warn?.({ plan: leadPlan.warn }, 'lead: незнакомый тариф, сохраняю как unknown')
      const invoice = normalizeInvoice(b.invoice_channel, b.invoice_contact)
      if (invoice.warn) app.log?.warn?.({ channel: invoice.warn }, 'lead: контакт для счёта отброшен — канал не из списка или пустой контакт')
      const invEmail = invoice.channel === 'email' ? invoice.contact : ''
      const invMessenger = invoiceMessengerValue(invoice.channel, invoice.contact)
      const invLine = invoice.channel ? `Счёт: ${invoiceLabel(invoice.channel, invoice.contact)}` : ''
      const planLine = leadPlan.plan ? `Тариф: ${leadPlanTitle(leadPlan.plan)}` : ''
      // Откуда пришёл человек (ADR-027): сайт берёт из window.nvAttribution() счётчика. Нет — канал пустой («не указан»).
      const attr = normalizeAttribution(b.attribution)
      const attrArgs = [attr.channel, attr.utm_source, attr.utm_medium, attr.utm_campaign, attr.ref_host, attr.landing]
      // Слепок согласия (ТЗ сайта Визор, раздел «Про consent»; 152-ФЗ ст.9 в редакции
      // с 2026-09-01 требует, чтобы оператор МОГ ДОКАЗАТЬ согласие). Сайт шлёт
      // {version, text, accepted_at} в каждой заявке — сохраняем как прислано, без
      // требования непустоты: отсутствие/пустой consent — тоже значимый факт (старая
      // версия клиента сайта, ручной тест), и это не повод ронять приём заявки.
      const consentIn = b.consent && typeof b.consent === 'object' ? b.consent : {}
      // Нераспознанные ключи ВНУТРИ consent — предупреждение, тем же приёмом, что и
      // у полей верхнего уровня (независимая проверка, раунд 24): без этого опечатка
      // клиента (например, camelCase acceptedAt вместо контрактного accepted_at) молча
      // теряла бы поле целиком — accepted_at ушёл бы в NULL без единого следа в логах.
      warnUnknownFields('leads.consent', consentIn, CONSENT_FIELDS)
      // version/text — СТРОГО typeof === 'string', тем же правилом, что уже было у
      // accepted_at (независимая проверка, раунд 24): раньше text через String(v ?? '')
      // молча стрингифицировал ЛЮБОЙ тип («[object Object]» для вложенного объекта и
      // т.п.) — не риск инъекции (параметризованный INSERT), но бессмысленные данные
      // под видом «сохранено как прислано». Неверный тип теперь приравнивается к
      // отсутствию поля — так же, как уже было у accepted_at.
      // CONSENT_TEXT_MAX — компромисс между раундом 22 (5000 было тихо мало для
      // настоящей политики на несколько тысяч слов — обрубало заявленное «хранится
      // целиком») и раундом 25 (совсем без потолка одна заявка легально уносит до
      // ~64 КБ — bodyLimit — в consents.text; распределённый флуд по многим IP,
      // каждый под hardRateLimited, а не под квотой на приём (см. leadNotifyBudgetOk
      // выше, раунды 17/19: квота НИКОГДА не блокирует приём) — превращает это в
      // счётчик места на диске, а не просто мусорные карточки). 20 000 символов с
      // огромным запасом покрывает любую настоящую политику (несколько тысяч слов),
      // но остаётся конечным, предсказуемым потолком на строку, а не «весь bodyLimit».
      // Полностью проблему распределённого флуда это НЕ решает — тот же остаточный
      // риск, что уже принят в раундах 17/19 для роста contacts/deals, просто с
      // ощутимо более низким потолком на одну запись, чем без этой правки.
      //
      // Обрезка ТЕПЕРЬ ВИДНА, а не тиха (независимая проверка, раунд 27): раунд 22
      // прямо требовал «нельзя тихо обрезать — это же и есть доказательство», а
      // раунд 25 требовал потолок. textTruncated (миграция v11 → consents.text_truncated)
      // разрешает оба разом — потолок остаётся (защищает диск), но факт обрезки
      // записывается рядом с самим текстом, а не теряется молча.
      const consent = normalizeConsent(consentIn)
      if (!contactInfo && name === 'Без имени') {
      await idempotencyFinish(claim.id, 204)
      return reply.code(204).send()
      }

      // Проект: домен сайта (Origin — доверенный сигнал) → поле формы (запасной путь,
      // только когда Origin не пришёл или не опознан) → проект по умолчанию. Раньше
      // поле формы могло молча ПЕРЕКРЫТЬ уже определённый по Origin проект —
      // недоверенный клиент мог так загрязнить инбокс соседнего бизнеса (ТЗ сайта,
      // §2: «project передаёт сам недоверенный клиент»).
      // Заявку не отвергаем никогда: потерянный лид хуже, чем лид не в том проекте —
      // второе видно в CRM и правится одним кликом, первое не восстановить.
      const byOrigin = await projectByOrigin(req.headers.origin)
      let projectId = byOrigin ? byOrigin.id : DEFAULT_PROJECT_ID
      if (!byOrigin) {
      const asked = trim(b.project, 100)
      if (asked) {
        const pid = await resolveProjectId(asked)
        if (pid) projectId = pid
        else app.log?.warn?.({ asked, origin: req.headers.origin }, 'lead: неизвестный проект, беру запасной')
      }
      }
      // Дубли: тот же человек мог заполнить форму, а потом написать в чат. Две карточки
      // на одного клиента рвут историю пополам, поэтому вторую не заводим — привязываем
      // заявку к существующей (ADR-014). Ошибочную склейку видно сразу и она поправима:
      // у сделки и у действия можно сменить контакт в обычной форме редактирования.
      const ts = now()
      const vizorProjectId = await resolveProjectId('nevarium-vizor')
      // Ключ идемпотентности застолбляется ДО транзакции (claim-first, см.
      // idempotencyClaim), а вот его ЗАКРЫТИЕ — внутри неё, последним шагом. Так
      // владение перепроверяется, пока откат ещё возможен: перехваченный по аренде
      // захват обязан отменить всю работу, иначе оживший прежний владелец заводит
      // вторую карточку (см. IdempotencyLost ниже).
      const result = await withMutation(async (tx) => {
      // Поиск дубля — ВНУТРИ транзакции, на `tx`, и это не стилистика (найдено
      // независимым ревью). Он определяет, завести новый контакт или дописать в
      // существующий; читая его через пул, мы принимали решение ДО барьера
      // обслуживания, а писали после. Во время восстановления дампа это значило:
      // прочитали контакт №N (человек А), подождали на барьере, а записали заметку,
      // транскрипт чата и слепок согласия отправителя в восстановленный контакт №N —
      // уже человека Б. Смешивание ПДн двух людей, 152-ФЗ.
      const existing = await findExistingContact(contactInfo, projectId, tx)
      let inner
      if (!existing) {
        // Телефон — основной идентификатор (сайты присылают +7XXXXXXXXXX / E.164,
        // задание 2026-10-03, §4): кладём его в phone, а не в messenger. В messenger —
        // только то, что не почта и не похоже на номер (ник, старые клиенты сайтов).
        const isEmail = /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(contactInfo)
        const isPhone = !isEmail && Boolean(phoneKeyIfPlausible(contactInfo))
        let email = isEmail ? contactInfo : ''
        const phone = isPhone ? contactInfo : ''
        let messenger = isEmail || isPhone ? '' : contactInfo
        // Контакт для счёта — в карточку, если поле пустое; занято другим — не затираем,
        // а дописываем в заметку заявки (задание сайта 2026-10-16, п. 2).
        let invoiceOverflow = false
        // Почта из поля `email` — раньше контакта для счёта; уже занята другой почтой (контакт — почта) — строкой в заметку сделки.
        let emailOverflow = false
        if (leadEmail) { if (!email) email = leadEmail; else if (email.toLowerCase() !== leadEmail) emailOverflow = true }
        if (invEmail) { if (!email) email = invEmail; else if (email.toLowerCase() !== invEmail) invoiceOverflow = true }
        if (invMessenger) { if (!messenger) messenger = invMessenger; else if (messenger !== invMessenger) invoiceOverflow = true }
        const dealNote = invoiceOverflow || emailOverflow ? [note, invoiceOverflow ? invLine : '', emailOverflow ? leadEmailLine : ''].filter(Boolean).join('\n') : note
        const cid = (await tx.prepare('INSERT INTO contacts (name, email, phone, messenger, note, source, suspicious, project_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id')
          .run(name, email, phone, messenger, '', isChat ? 'site-chat' : 'site-form', suspicious ? 1 : 0, projectId, ts, ts)).lastInsertRowid
        const did = (await tx.prepare(`INSERT INTO deals (contact_id, title, stage, note, project_id, plan, invoice_channel, invoice_contact, ${ATTR_COLS}, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`)
          .run(cid, title, 'Новый', dealNote, projectId, leadPlan.plan, invoice.channel, invoice.contact, ...attrArgs, ts, ts)).lastInsertRowid
        if (transcript) {
          await tx.prepare('INSERT INTO interactions (contact_id, type, note, happened_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(cid, 'сообщение', transcript, ts, ts, ts)
        }
        inner = { contactId: cid, dealId: did, repeat: false }
      } else {
        const cid = existing.id
        // Из архива возвращаем: иначе повторная заявка не покажется в инбоксе,
        // то есть тихо потеряется — а терять заявки нам нельзя ни при каких условиях.
        if (existing.archived) await tx.prepare('UPDATE contacts SET archived = 0, updated_at = ? WHERE id = ?').run(ts, cid)
        else await tx.prepare('UPDATE contacts SET updated_at = ? WHERE id = ?').run(ts, cid)
        // Контакт для счёта — в пустые поля карточки; занятые не трогаем (строка «Счёт:»
        // всё равно попадает в историю ниже и в саму сделку).
        if (leadEmail && !existing.email) await tx.prepare("UPDATE contacts SET email = ? WHERE id = ? AND COALESCE(email, '') = ''").run(leadEmail, cid)
        if (invEmail && !existing.email) await tx.prepare("UPDATE contacts SET email = ? WHERE id = ? AND COALESCE(email, '') = ''").run(invEmail, cid)
        if (invMessenger && !existing.messenger) await tx.prepare("UPDATE contacts SET messenger = ? WHERE id = ? AND COALESCE(messenger, '') = ''").run(invMessenger, cid)

        // Открытая сделка уже есть — значит это то же самое обращение, а не новое:
        // второй карточкой в воронке та же возможность считалась бы дважды.
        const termMarks = TERMINAL_STAGES.map(() => '?').join(',')
        const openDeal = await tx
          .prepare(`SELECT id, plan FROM deals WHERE contact_id = ? AND NOT (stage IN (${termMarks})) ORDER BY id DESC LIMIT 1`)
          .get(cid, ...TERMINAL_STAGES)
        let dealId
        if (openDeal) {
          dealId = openDeal.id
          await tx.prepare('UPDATE deals SET updated_at = ? WHERE id = ?').run(ts, dealId)
          // Тариф и счёт в сделке — последние присланные; прежний тариф остаётся в истории.
          if (leadPlan.plan) await tx.prepare('UPDATE deals SET plan = ? WHERE id = ?').run(leadPlan.plan, dealId)
          if (invoice.channel) await tx.prepare('UPDATE deals SET invoice_channel = ?, invoice_contact = ? WHERE id = ?').run(invoice.channel, invoice.contact, dealId)
          // Источник сделки — первый известный: повторная заявка его не перезаписывает, только заполняет пустой.
          if (attr.channel) {
            await tx.prepare("UPDATE deals SET channel = ?, utm_source = ?, utm_medium = ?, utm_campaign = ?, ref_host = ?, landing = ? WHERE id = ? AND COALESCE(channel, '') = ''")
              .run(...attrArgs, dealId)
          }
        } else {
          // Все сделки закрыты — человек вернулся с новой задачей, это новая сделка.
          dealId = (await tx.prepare(`INSERT INTO deals (contact_id, title, stage, note, project_id, plan, invoice_channel, invoice_contact, ${ATTR_COLS}, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`)
            .run(cid, title, 'Новый', note, projectId, leadPlan.plan, invoice.channel, invoice.contact, ...attrArgs, ts, ts)).lastInsertRowid
        }
        const prevPlan = openDeal?.plan && leadPlan.plan && openDeal.plan !== leadPlan.plan ? `(в сделке был тариф: ${leadPlanTitle(openDeal.plan)})` : ''

        // Повторное обращение записываем в историю целиком: заголовок и заметка
        // новой заявки иначе потерялись бы, ведь сделку мы переиспользовали.
        const lines = [
          openDeal ? 'Повторная заявка (сделка уже в работе)' : 'Клиент вернулся с новой заявкой',
          title ? `Задача: ${title}` : '',
          planLine ? `${planLine}${prevPlan ? ` ${prevPlan}` : ''}` : '',
          invLine,
          leadEmailLine,
          note ? `Заметка: ${note}` : '',
          `Источник: ${isChat ? 'чат Невы' : 'форма на сайте'}`,
          attr.channel ? `Откуда пришёл: ${channelTitle(attr.channel)}${attr.utm_campaign ? ` (кампания ${attr.utm_campaign})` : ''}` : '',
        ].filter(Boolean).join('\n')
        await tx.prepare('INSERT INTO interactions (contact_id, deal_id, type, note, happened_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
          .run(cid, dealId, 'сообщение', lines, ts, ts, ts)
        if (transcript) {
          await tx.prepare('INSERT INTO interactions (contact_id, deal_id, type, note, happened_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
            .run(cid, dealId, 'сообщение', transcript, ts, ts, ts)
        }

        // Клиент написал сам — напоминания «узнать, не передумал ли» больше не нужны
        // и выглядели бы невнимательностью. Снимаем незакрытые, выполненные не трогаем.
        const seqs = await tx.prepare("SELECT id FROM winback_sequences WHERE contact_id = ? AND status = 'active'").all(cid)
        for (const seq of seqs) {
          await tx.prepare('DELETE FROM tasks WHERE winback_sequence_id = ? AND done = 0').run(seq.id)
          await tx.prepare("UPDATE winback_sequences SET status = 'cancelled', finished_at = ? WHERE id = ?").run(ts, seq.id)
        }
        // Клиент сам оставил новую заявку — отметка «просил не связываться» снимается (ADR-038, задание сайта 2026-12-16).
        // Только у заявки без пометки «подозрительная»: снять чужую просьбу, зная лишь телефон человека, не должно быть
        // просто; сотрудник снимет её в карточке, если заявка настоящая.
        if (!suspicious) {
          const cleared = await tx.prepare('UPDATE contacts SET no_contact = 0, updated_at = ? WHERE id = ? AND no_contact = 1').run(ts, cid)
          if (cleared.changes) await audit(SYSTEM_REQ, 'no_contact_cleared', 'contacts', cid, 'отметка «просил не связываться» снята: клиент сам оставил новую заявку', tx, cid)
        }
        inner = { contactId: cid, dealId, repeat: true, returned: seqs.length > 0 }
      }

      // Окно прикрепления фото (ADR-022): только форма сайта Визора, не «подозрительная», с ключом
      // идемпотентности (он же request_id в POST /api/leads/{request_id}/photos). Живёт 2 часа.
      if (requestId && !isChat && !suspicious && vizorProjectId && projectId === vizorProjectId) {
        await tx.prepare('INSERT INTO lead_intake (request_id, contact_id, deal_id, created_at) VALUES (?, ?, ?, ?) ON CONFLICT (request_id) DO NOTHING')
          .run(requestId, inner.contactId, inner.dealId, ts)
      }

      // Слепок согласия — одна строка на КАЖДУЮ отправку (не только на новый контакт):
      // повторное обращение того же человека может нести другую версию политики или
      // другой момент согласия, а дедуп (ADR-014) намеренно переиспользует контакт/
      // сделку — терять из-за этого согласие нельзя, поэтому запись безусловная.
      // requester = contactInfo как прислано в форме — независимое от contact_id
      // доказательство личности, переживающее любой импорт (см. миграцию v11).
      await tx.prepare('INSERT INTO consents (contact_id, deal_id, project_id, requester, version, text, text_truncated, accepted_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(inner.contactId, inner.dealId ?? null, projectId, contactInfo, consent.version, consent.text, consent.textTruncated ? 1 : 0, consent.acceptedAt || null, ts)

      // В уведомление кладём только обезличенное: проект, источник, ссылку на карточку.
      // Имя, контакт и текст заявки остаются в CRM на российском сервере — Telegram
      // зарубежный, и отправка туда ПДн была бы трансграничной передачей (152-ФЗ).
      //
      // ВСЁ ЭТО — ВНУТРИ транзакции, как и у /api/pd-requests. Раньше здесь стояло
      // обратное решение с обоснованием «повтор погасит дедупликация», и оно было
      // ОШИБОЧНЫМ (найдено независимой проверкой и воспроизведено). Дедупликация
      // читает базу ДО транзакции: если наш захват ключа перехватили по аренде, то
      // перехватчик и мы работаем ОДНОВРЕМЕННО, оба видим `existing = null`, потому
      // что ни один ещё не закоммитил, — и оба заводим свой контакт со своей сделкой.
      // Склеивать там уже нечего. Единственная защита — проверка владения ВНУТРИ
      // транзакции: не наш ключ, значит откатываемся целиком.
      //
      // Цена — бюджет уведомлений тратится до гарантированного коммита (счётчик в
      // памяти, откатом не возвращается). Это дёшево и осознанно: бюджет всего лишь
      // прячет уведомления при всплеске, а альтернатива — потерянное уведомление о
      // заявке, чего допускать нельзя.
      if (await leadNotifyBudgetOk(projectId, tx)) {
        const project = await tx.prepare('SELECT display_name FROM projects WHERE id = ?').get(projectId)
        await enqueue(tx, 'lead', {
          projectName: project?.display_name || '',
          source: isChat ? 'чат' : 'форма',
          // Без номера карточки (ADR-034): ссылка в уведомлении ведёт на главную CRM.
          suspicious,
          // repeat/returned — не ПДн: это про историю обращения, а не про человека
          repeat: Boolean(inner.repeat),
          returned: Boolean(inner.returned),
          // Код тарифа — не ПДн (задание сайта 2026-10-16, п. 4); контакт для счёта — НИКОГДА.
          plan: leadPlan.plan,
        })
      }
      if (!(await idempotencyFinish(claim.id, 204, tx))) throw new IdempotencyLost()

      return inner
      })
      const contactId = result.contactId
      // Транзакция закоммичена — только теперь эскалация считается отправленной.
      if (pendingQuotaWarn !== null) { leadQuotaWarnedAt.set(pendingQuotaWarn, Date.now()); pendingQuotaWarn = null }

      // Без номера карточки (ADR-034): лог процесса уходит в журнал платформы, который CRM не может почистить при удалении.
      app.log?.info?.({ projectId, suspicious, repeat: result.repeat }, 'lead accepted')
      return reply.code(204).send()
    } catch (err) {
      // Наш захват перехватили по аренде: работа откачена, а логическая отправка
      // уже обслужена перехватчиком. Отвечаем ЕГО результатом, а не 500 — то же
      // решение и по той же причине, что у /api/pd-requests ниже. Ключ не трогаем:
      // он теперь чужой.
      if (err.idempotencyLost) {
        const cur = await db
          .prepare('SELECT status_code FROM idempotency_keys WHERE scope = ? AND request_id = ?')
          .get('leads', requestId)
        app.log?.warn?.({ requestId }, 'lead: захват ключа перехвачен по аренде, работа откачена')
        return reply.code(cur?.status_code ?? 429).send()
      }
      // Настоящая ошибка (не штатный ранний выход выше, те возвращают до сюда) —
      // снимаем застолбление ключа, иначе повтор с тем же ключом бьётся в 429
      // без конца (см. idempotencyAbandon).
      await idempotencyAbandon(claim.id)
      throw err
    }
  })

  // ---------- публичный приём запросов по персональным данным ----------
  // Форма на сайтах: человек может сам потребовать удалить данные, не дожидаясь письма.
  // Тот же CORS и та же философия, что у лидов: запрос не отвергаем никогда — потерянный
  // запрос это просроченное обязательство и повод для жалобы в РКН (ADR-011).
  app.options('/api/pd-requests', async (req, reply) => {
    if (!(await leadOriginAllowed(req.headers.origin))) return reply.header('vary', 'Origin').code(403).send()
    return reply
      .header('vary', 'Origin')
      .header('access-control-allow-origin', req.headers.origin)
      .header('access-control-allow-methods', 'POST, OPTIONS')
      .header('access-control-allow-headers', 'content-type, idempotency-key')
      .header('access-control-max-age', '86400')
      .code(204)
      .send()
  })

  app.post('/api/pd-requests', { bodyLimit: 65536 }, async (req, reply) => {
    await applyLeadCors(req, reply)
    const b = req.body ?? {}
    const requestId = idempotencyKey(req, b)
    // Claim-first — см. комментарий у /api/leads выше.
    const claim = await idempotencyClaim('pd_requests', requestId)
    if (!claim.claimed) return reply.code(claim.statusCode).send()
    try {
      if (hardRateLimited('pd_requests', req.ip)) {
        await idempotencyAbandon(claim.id)
        return reply.code(429).send()
      }
      // ПОСЛЕ hardRateLimited — та же причина, что у /api/leads (раунд 27).
      warnUnknownFields('pd_requests', b, PD_REQUEST_FIELDS)

      // honeypot — НЕ молчаливый дроп, в отличие от лидов. Независимая проверка указала
      // на асимметрию: скрытое поле обычно не подделывает ничего, кроме ботов, но
      // потерянный лид — упущенная продажа, а потерянный запрос по ПДн — просроченное
      // законное обязательство (10 рабочих дней, ADR-011) без единого следа, при этом
      // отправителю показан «успех». Цена ложного срабатывания здесь категорически выше
      // цены пропустить часть спама — поэтому только помечаем подозрительным (как раньше
      // до этой сессии), запрос всё равно регистрируется и попадает в срок.
      const requester = trim(b.contact, 300)
      if (!requester) {
        await idempotencyFinish(claim.id, 400)
        return reply.code(400).send({ error: 'contact_required' })
      }
    // ПОЛНОСТЬЮ опущенное поле — прежний дефолт «удалить» сохранён: так вело себя
    // публичное API до этой сессии, и уже развёрнутый клиент (сайт), который его не
    // передаёт, не должен тихо получить другой смысл запроса.
    //
    // ЯВНО присланный, но нераспознанный kind (опечатка, рассинхрон версий клиента и
    // сервера, чужой интегратор) — независимая проверка нашла: любой автоматический
    // ремап (в т.ч. на менее опасный «access», как было здесь раньше) тихо ПОДМЕНЯЕТ
    // юридический смысл запроса — «удалить» превращается в «узнать», сотрудник
    // выполнит не то обязательство. Правильно — сохранить как прислано и оставить
    // видимым для ручной классификации: интерфейс (`kinds[row.kind] ?? row.kind`) и
    // так показывает сырое значение, а обезличивание уже блокируется для любого
    // kind вне ['delete','stop'] — нераспознанный автоматически безопасен по этой оси.
    let kind = 'delete'
    if (b.kind !== undefined) {
      kind = trim(b.kind, 50) || 'delete'
      if (!PD_REQUEST_KINDS[kind]) app.log?.warn?.({ kind: b.kind }, 'pd-request: нераспознанный вид запроса, сохраняю как есть — нужна ручная классификация')
    }
    const suspicious = Boolean(b.website) || leadSuspicious(req.ip)

    // Проект: домен сайта (доверенный) → поле формы (запасной путь, только без
    // Origin) → по умолчанию — тот же порядок и та же причина, что у лидов выше.
    const byOrigin = await projectByOrigin(req.headers.origin)
    let projectId = byOrigin ? byOrigin.id : DEFAULT_PROJECT_ID
    if (!byOrigin) {
      const asked = trim(b.project, 100)
      if (asked) projectId = (await resolveProjectId(asked)) || projectId
    }
    // Запрос по ПДн — БЕЗ квоты на проект вообще, ни на приём, ни на уведомление
    // (см. развёрнутый разбор у leadNotifyBudgetOk выше, раунды 17 и 19): сохраняется,
    // получает due_date и уведомляет сотрудника всегда, каждый раз.

    // Ищем человека в базе сами — по точному совпадению почты или мессенджера, ВНУТРИ
    // проекта (независимая проверка нашла: без project_id тот же email/телефон в
    // Лаб ИИ и Визоре — разных бизнесах — мог склеить чужого человека, и через новый
    // workflow верификации это давало бы «подтверждённое» обезличивание не того
    // контакта). Та же граница, что уже используется в findExistingContact/ADR-014.
    // Не нашли — оставляем contact_id пустым: сотрудник сопоставит вручную, а срок
    // уже идёт, поэтому запрос всё равно должен быть зарегистрирован.

    const dueDate = addWorkdays(mskToday())
    const ts = now()
    const note = [trim(b.note, 800), suspicious ? '⚠️ подозрительная отправка (ловушка или частые обращения с одного адреса)' : '']
      .filter(Boolean).join('\n')
    // status = 'pending_unverified': публичная форма не подтверждает личность
    // отправителя — им может быть кто угодно, знающий контакт жертвы (см. ADR-015).
    // PATCH {erase:true} ниже блокирует исполнение, пока сотрудник не подтвердит
    // личность по каналу из карточки контакта в CRM и не переведёт статус дальше.
    //
    // Ключ застолблён ДО этой транзакции (claim-first, см. /api/leads выше), а
    // закрывается ВНУТРИ неё — вместе с INSERT и enqueue, одним неделимым фактом.
    const base = String(process.env.CRM_BASE_URL || '').trim().replace(/\/+$/, '')
    // ОДНА транзакция на всё: сам запрос, уведомление в очередь и закрытие ключа
    // идемпотентности. Раньше в неё входил только INSERT (хотя соседний комментарий
    // обещал обратное), а enqueue и idempotencyFinish шли после коммита — и это
    // не теоретическая придирка: если между ними падала база (у управляемого
    // Postgres рестарт при обслуживании — штатное событие), catch ниже снимал
    // застолбление ключа, ХОТЯ запрос уже создан. Повтор сайта с тем же ключом
    // застолблял его заново и заводил ВТОРОЙ запрос. У лидов такой дубль гасит
    // дедупликация (ADR-014), а у запросов по ПДн её нет вовсе — дубль означает
    // второй 10-дневный срок по 152-ФЗ на одно и то же обращение.
    //
    // enqueue и idempotencyFinish получают `tx`, а не внешний `db` — иначе они
    // молча выполнились бы на ДРУГОМ соединении, вне транзакции (см. преамбулу
    // server/db-adapter.js).
    const accepted = await withMutation(async (tx) => {
      // Поиск контакта — ВНУТРИ транзакции, на `tx` (найдено независимым ревью).
      // Его результат уходит в pd_requests.contact_id и дальше служит основанием для
      // НЕОБРАТИМОГО обезличивания. Через пул он читался ДО барьера обслуживания:
      // во время восстановления дампа запрос привязывался бы к контакту №N, каким тот
      // был ДО restore, а после restore под этим номером уже другой человек — и его
      // бы и стёрли по подтверждённому запросу.
      // Тем же сравнением, что дедуп заявок (findExistingContact): телефон — по
      // phoneKey, иначе «+79215551488» из формы не находил карточку с «8 921 555-14-88».
      const found = await findExistingContact(requester, projectId, tx)
      const info = await tx.prepare(`INSERT INTO pd_requests (contact_id, kind, status, requester, note, source, project_id, due_date, created_at, updated_at)
        VALUES (?, ?, 'pending_unverified', ?, ?, ?, ?, ?, ?, ?) RETURNING id`)
        .run(found?.id ?? null, kind, requester, note, 'site-form', projectId, dueDate, ts, ts)

      // Уведомление обезличено для ОБОИХ каналов, в отличие от заявок: здесь ПДн не
      // нужны по существу — важны вид запроса и срок, кто именно — видно в CRM по ссылке.
      // БЕЗ квоты на уведомление (раунд 19, см. комментарий выше) — ПДн-запрос
      // уведомляет ВСЕГДА, каждый раз, без исключений.
      await enqueue(tx, 'text', {
        text: [
          '⚠️ <b>Запрос по персональным данным</b>',
          `Вид: ${PD_REQUEST_KINDS[kind] || `нераспознанный (${escHtml(kind)}) — нужна классификация`}`,
          `Исполнить до: <b>${dueDate}</b>`,
          found ? 'Клиент найден в базе автоматически.' : 'Клиента в базе не нашли — сопоставить вручную.',
          base ? `Открыть: ${base}/crm/privacy` : 'Открыть раздел «Права ПДн» в CRM',
        ].join('\n'),
      })
      // Последним шагом транзакции — и это не формальность: если наш захват за
      // время работы перехватили по аренде, здесь 0 строк, и мы ОБЯЗАНЫ откатиться.
      // Иначе перехватчик уже создал запрос и уведомил, а мы добавили бы вторые.
      // Проверка стоит внутри транзакции именно чтобы откат был возможен: после
      // COMMIT отменять было бы нечего.
      if (!(await idempotencyFinish(claim.id, 204, tx))) throw new IdempotencyLost()
      return { id: info.lastInsertRowid, matched: Boolean(found) }
    })
    app.log?.info?.({ kind, projectId, matched: accepted.matched, suspicious }, 'pd request accepted')
    return reply.code(204).send()
    } catch (err) {
      // Наш захват перехватили по аренде: работа откачена, а логическая отправка
      // уже обслужена перехватчиком. Отвечаем ЕГО результатом, а не 500 — с точки
      // зрения сайта это одна и та же отправка, и она удалась. Ключ не трогаем:
      // он теперь чужой. status_code ещё NULL (перехватчик не закончил) — 429,
      // тот же «повторите с тем же ключом», который сайт уже понимает.
      if (err.idempotencyLost) {
        const cur = await db
          .prepare('SELECT status_code FROM idempotency_keys WHERE scope = ? AND request_id = ?')
          .get('pd_requests', requestId)
        app.log?.warn?.({ requestId }, 'pd-request: захват ключа перехвачен по аренде, работа откачена')
        return reply.code(cur?.status_code ?? 429).send()
      }
      await idempotencyAbandon(claim.id)
      throw err
    }
  })

  app.get('/api/health', async () => ({ ok: true }))

  // ---------- статика фронта (для App Platform: один контейнер вместо app+Caddy) ----------
  // staticDir передаётся только в проде (server/index.js), когда dist/ реально собран —
  // на тестах и в dev-режиме (Vite proxy) эта ветка не активируется вообще.
  if (staticDir && fs.existsSync(staticDir)) {
    app.register(staticPlugin, { root: staticDir })
    app.setNotFoundHandler((req, reply) => {
      // /api/* без совпавшего роута — настоящий 404, не отдаём под него HTML
      if (req.raw.url.startsWith('/api/')) return reply.code(404).send({ error: 'not_found' })
      // SPA-роутинг (react-router): любой другой путь — index.html, дальше решает браузер
      reply.sendFile('index.html')
    })
  }

  return app
}
