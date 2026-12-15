import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildApp } from './app.js'
import { bootstrapAdmin } from './bootstrap.js'
import { enqueue, startOutboxWorker } from './telegram.js'
import { scheduleEntitlementReminders } from './entitlements.js'
import { scheduleAuthHousekeeping } from './account.js'
import { schedulePhotoHousekeeping } from './photos.js'
import { mskToday } from './app.js'
import { now } from './db.js'
import { withTransaction, maintenanceBarrier } from './db-adapter.js'

const secret = process.env.JWT_SECRET
if (!secret || secret.length < 16) {
  console.error('JWT_SECRET не задан или короче 16 символов — сервер не стартует.')
  process.exit(1)
}

// server/ и dist/ лежат рядом в собранном образе (см. deploy/Dockerfile) — путь
// считаем от расположения этого файла, а не от текущей рабочей директории.
const staticDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist')

// DB_FILE (путь к SQLite) заменён на DATABASE_URL (строка подключения к Postgres) —
// перевод на Postgres, план в nevarium-lab#3. buildApp — теперь async.
const app = await buildApp({
  dbConfig: process.env.DATABASE_URL,
  secret,
  secure: process.env.NODE_ENV !== 'development',
  logger: true,
  staticDir,
})

await bootstrapAdmin(app.db, { log: app.log })

startOutboxWorker(app.db, { log: app.log })
// История входов старше 90 дней и просроченные ссылки из писем — убрать (ADR-020).
scheduleAuthHousekeeping(app.db, { now, log: app.log })
// Фото заявок (ADR-022): окно приёма, «📷 N фото» в мессенджеры, удаление объектов из бакета — раз в минуту.
schedulePhotoHousekeeping(app, { log: app.log })
// Напоминания о конце срока тарифа (ADR-019): раз в час, каждое — один раз на срок.
scheduleEntitlementReminders(app.db, {
  log: app.log,
  now,
  mskToday: () => mskToday(),
  enqueue,
  baseUrl: process.env.CRM_BASE_URL,
  withMutation: (fn) => withTransaction(app.db.pool, async (tx) => { await maintenanceBarrier(tx); return fn(tx) }),
})

// Удаление карточек (ADR-035): обезличенные до ADR-035 (и вернувшиеся из старого дампа) и без обращений дольше 3 лет —
// через минуту после старта и дальше раз в сутки по МСК. В лог — только код ошибки: текст ошибки Postgres может нести
// номер карточки (ADR-034).
let retentionDay = null
const retentionTick = async () => {
  const day = mskToday()
  if (day === retentionDay) return
  try {
    await app.runRetentionSweep({ today: day })
    retentionDay = day
  } catch (err) {
    app.log.error({ code: err.code }, 'retention sweep failed')
  }
}
// Акты об уничтожении (ADR-036) — до первой уборки: акты из копий в S3 (база восстановлена из бэкапа Timeweb), акты задним
// числом за удаления до ADR-036, повтор удалений, вернувшихся с восстановлением. Затем уборка, дальше — раз в час.
setTimeout(async () => {
  try {
    const r = await app.actsStartup()
    app.log.info({ restored: r.restored, backfilled: r.backfilled, replayed: r.replayed }, 'acts startup')
  } catch (err) {
    app.log.error({ code: err.code }, 'acts startup failed')
  }
  await retentionTick()
}, 60_000).unref()
setInterval(retentionTick, 60 * 60_000).unref()

const port = Number(process.env.PORT || 3001)
app.listen({ port, host: '0.0.0.0' }).then(() => {
  app.log.info(`CRM API on :${port}`)
})
