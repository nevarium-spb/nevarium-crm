import { useCallback, useEffect, useRef, useState } from 'react'
import { api, repo } from '../api.js'
import { Modal, apiErrorToast, toast } from '../ui.jsx'
import AccountSettings from './AccountSettings.jsx'

export default function Settings({ user }) {
  const isAdmin = user.role === 'admin'
  const [users, setUsers] = useState([])
  const [diag, setDiag] = useState(null)
  const [userModal, setUserModal] = useState(null) // {} для нового, user для сброса пароля
  const [intake, setIntake] = useState(null)
  const fileRef = useRef(null)

  const load = useCallback(() => {
    api('/crm/users').then((r) => setUsers(r.items)).catch(apiErrorToast)
    repo.diagnostics().then(setDiag).catch(() => setDiag(null))
    api('/crm/intake').then(setIntake).catch(() => setIntake(null))
  }, [])
  useEffect(load, [load])

  const exportJson = async () => {
    try {
      const data = await api('/crm/export')
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' })
      const a = document.createElement('a')
      a.href = URL.createObjectURL(blob)
      a.download = `nevarium-crm-${new Date().toISOString().slice(0, 10)}.json`
      a.click()
      URL.revokeObjectURL(a.href)
      toast('Экспорт готов')
    } catch (err) { apiErrorToast(err) }
  }

  const importJson = async (file) => {
    if (!file) return
    if (!window.confirm('Импорт ЗАМЕНИТ все текущие данные CRM (контакты, сделки, задачи, историю). Продолжить?')) return
    if (!window.confirm('Точно? Отменить будет нельзя. Рекомендуем сначала сделать экспорт.')) return
    try {
      const text = await file.text()
      const res = await api('/crm/import', { method: 'POST', body: JSON.parse(text) })
      toast(`Импортировано: ${Object.entries(res.counts).map(([k, v]) => `${k}: ${v}`).join(', ')}`)
      load()
    } catch (err) {
      if (err instanceof SyntaxError) toast('Файл повреждён — ничего не импортировано', 'error')
      else if (err.data?.error === 'newer_version') toast('Файл из более новой версии — обновите приложение', 'error')
      else if (err.data?.error === 'bad_file') toast('Файл повреждён — ничего не импортировано', 'error')
      // Отдельная ветка, и она важна именно в аварии: сервер отличает «файл плохой» от
      // «база сейчас не может». Без неё временный отказ выглядел бы как испорченный
      // бэкап, и его могли бы выбросить — а он единственный.
      else if (err.data?.error === 'db_unavailable') toast('База временно недоступна — файл цел, повторите восстановление', 'error')
      else if (err.data?.error === 'maintenance') toast('Идёт восстановление базы — повторите через минуту', 'error')
      else apiErrorToast(err)
    } finally {
      if (fileRef.current) fileRef.current.value = ''
    }
  }

  const demoSeed = async () => {
    try {
      await api('/crm/demo-seed', { method: 'POST' })
      toast('Демо-данные добавлены')
      load()
    } catch (err) { apiErrorToast(err) }
  }

  const demoClear = async () => {
    try {
      await api('/crm/demo', { method: 'DELETE' })
      toast('Демо-данные удалены')
      load()
    } catch (err) { apiErrorToast(err) }
  }

  const removeUser = async (u) => {
    if (!window.confirm(`Удалить пользователя ${u.name}? Его сессии закроются, записи сохранят авторство.`)) return
    try {
      await api(`/crm/users/${u.id}`, { method: 'DELETE' })
      toast('Пользователь удалён')
      load()
    } catch (err) { apiErrorToast(err) }
  }

  return (
    <>
      <h1 className="crm-h1">Настройки</h1>
      <div className="crm-sub">Вы вошли как {user.name} ({user.role === 'admin' ? 'администратор' : 'участник'})</div>
      {intake?.closed && <IntakeBanner intake={intake} />}
      <div className="settings-grid">
        <AccountSettings user={user} />
        <section className="tile" aria-label="Команда">
          <div className="tile-title"><span className="tile-num">01</span><h2>Команда</h2></div>
          {users.map((u) => (
            <div className="row-line" key={u.id}>
              <div>
                <div className="row-name">{u.name}</div>
                <div className="row-meta">{u.email} · {u.role === 'admin' ? 'администратор' : 'участник'}</div>
              </div>
              {isAdmin && (
                <span style={{ display: 'flex', gap: 6 }}>
                  <button className="btn" style={{ minHeight: 32, fontSize: 12 }} onClick={() => setUserModal(u)}>Сбросить пароль</button>
                  {u.id !== user.id && <button className="btn danger" style={{ minHeight: 32, fontSize: 12 }} onClick={() => removeUser(u)}>✕</button>}
                </span>
              )}
            </div>
          ))}
          {isAdmin && <button className="btn" style={{ marginTop: 10 }} onClick={() => setUserModal({})}>+ Пользователь</button>}
        </section>

        <section className="tile" aria-label="Данные">
          <div className="tile-title"><span className="tile-num">02</span><h2>Данные</h2></div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            {isAdmin ? (
              <>
                <button className="btn" onClick={exportJson}>Экспорт JSON</button>
                <a className="btn" href="/api/crm/contacts.csv" download>Контакты CSV</a>
                <button className="btn danger" onClick={() => fileRef.current?.click()}>Импорт JSON</button>
                <input ref={fileRef} type="file" accept="application/json" hidden onChange={(e) => importJson(e.target.files?.[0])} />
              </>
            ) : (
              <span className="crm-cap">Экспорт и импорт данных доступны администратору.</span>
            )}
          </div>
          <div className="crm-cap">Бэкап базы делает хостинг (Timeweb) каждый день; своего ночного бэкапа в CRM нет. «Экспорт JSON» — ручная копия и путь восстановления.</div>
          <div style={{ display: 'flex', gap: 8, marginTop: 14 }}>
            <button className="btn" onClick={demoSeed}>Добавить демо-данные</button>
            <button className="btn" onClick={demoClear}>Очистить демо</button>
          </div>
        </section>

        <section className="tile" aria-label="Диагностика">
          <div className="tile-title"><span className="tile-num">03</span><h2>Диагностика</h2></div>
          {!diag && <div className="empty">Недоступна</div>}
          {diag && (
            <div className="diag">
              <span>Схема БД: <b>v{diag.schemaVersion}</b> · Сервер (МСК): <b>{diag.serverTimeMsk}</b></span>
              <span>Контакты: <b>{diag.counts.contacts}</b> · Сделки: <b>{diag.counts.deals}</b> · Задачи: <b>{diag.counts.tasks}</b> · Действия: <b>{diag.counts.interactions}</b></span>
              <span>Уведомления в очереди: Telegram <b>{diag.outboxPending.tg}</b> · MAX <b>{diag.outboxPending.max}</b></span>
            </div>
          )}
          <div className="crm-cap">Рекомендуемый браузер — Chromium (Chrome, Edge, Яндекс). Данные хранятся на сервере.</div>
        </section>
      </div>
      {userModal && <UserModal existing={userModal.id ? userModal : null} onDone={load} onClose={() => setUserModal(null)} />}
    </>
  )
}

function UserModal({ existing, onDone, onClose }) {
  const [name, setName] = useState(existing?.name ?? '')
  const [email, setEmail] = useState(existing?.email ?? '')
  const [password, setPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [role, setRole] = useState('member')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  // Роль ЦЕЛИ: для нового пользователя — что выбрано в форме; при сбросе пароля
  // существующему — его текущая роль (её здесь не меняют). Должно совпадать
  // с сервером (server/app.js: POST/PATCH /api/crm/users) — иначе форма молча
  // пропустит пароль короче 16 символов для админа, а сервер его всё равно
  // отклонит с непонятной причиной.
  const targetRole = existing ? existing.role : role
  const minLen = targetRole === 'admin' ? 16 : 8

  const submit = async (e) => {
    e.preventDefault()
    if (busy) return
    setBusy(true)
    setError('')
    try {
      if (existing) await api(`/crm/users/${existing.id}`, { method: 'PATCH', body: { name, ...(password ? { password } : {}) } })
      else await api('/crm/users', { method: 'POST', body: { name, email, password, role } })
      toast(existing ? 'Изменения сохранены' + (password ? ' — сессии сброшены' : '') : 'Пользователь создан')
      onDone()
      onClose()
    } catch (err) {
      if (err.data?.error === 'email_taken') setError('Такой email уже есть.')
      else if (err.data?.error === 'bad_input') setError(`Проверьте поля: пароль минимум ${minLen} символов.`)
      else { apiErrorToast(err); setError('Не удалось сохранить.') }
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal title={existing ? `Пользователь: ${existing.name}` : 'Новый пользователь'} onClose={onClose}>
      <form className="crm-form" onSubmit={submit}>
        <label>Имя *<input value={name} onChange={(e) => setName(e.target.value)} required autoFocus /></label>
        {!existing && (
          <>
            <label>Email *<input type="email" value={email} onChange={(e) => setEmail(e.target.value)} required /></label>
            <label>Роль
              <select value={role} onChange={(e) => setRole(e.target.value)}>
                <option value="member">Участник</option>
                <option value="admin">Администратор</option>
              </select>
            </label>
          </>
        )}
        <label>
          {existing ? 'Новый пароль (необязательно)' : 'Пароль *'}
          <div className="pw-field">
            <input
              type={showPassword ? 'text' : 'password'}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              minLength={minLen}
              required={!existing}
            />
            <button
              type="button"
              className="pw-toggle"
              onClick={() => setShowPassword((v) => !v)}
              aria-label={showPassword ? 'Скрыть пароль' : 'Показать пароль'}
              tabIndex={-1}
            >
              {showPassword ? '🙈' : '👁'}
            </button>
          </div>
        </label>
        <div className="crm-cap">
          Минимум {minLen} символов{targetRole === 'admin' ? ' — у администратора доступ к экспорту базы и удалению данных клиентов, порог выше' : ''}.
        </div>
        {error && <p className="field-error" role="alert">{error}</p>}
        <div className="crm-form-actions">
          <button type="button" className="btn" onClick={onClose}>Отмена</button>
          <button type="submit" className="btn primary" disabled={busy}>{busy ? 'Сохраняем…' : 'Сохранить'}</button>
        </div>
      </form>
    </Modal>
  )
}

/** Приём закрыт (INTAKE_MODE=closed, ADR-026): какие домены стендов пропускаются и сколько запросов отклонено с запуска сервера. */
function IntakeBanner({ intake }) {
  const allowed = intake.allowedOrigins || []
  const last = intake.lastRefused
  return (
    <div className="intake-banner" role="status">
      <b>Приём закрыт (стенд)</b>
      <div>
        Заявки, запросы по персональным данным, фото и загрузки клиентов принимаются только с доменов стендов — данные настоящих
        людей в CRM не попадают. Вход сотрудников, кабинеты и NVizor работают. Открыть приём — убрать переменную INTAKE_MODE в Timeweb
        (на общем запуске, после удаления тестовых данных и уведомления в РКН).
      </div>
      <div>
        Домены стендов: {allowed.length ? allowed.map((a) => (a.project ? `${a.origin} → ${a.project}` : a.origin)).join(', ') : 'не заданы — приём закрыт для всех'}
      </div>
      <div>
        Отклонено с запуска сервера: {intake.refused}
        {last ? ` (последний — ${new Date(last.at).toLocaleString('ru-RU')}, ${last.origin || 'без домена'})` : ''}
      </div>
    </div>
  )
}
