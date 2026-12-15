// Блоки «Настроек» (ADR-020): мой профиль, безопасность, уведомления и сроки (админ).
import { useCallback, useEffect, useState } from 'react'
import { api } from '../api.js'
import { PASSWORD_REASONS } from '../AccountPages.jsx'
import { WRONG_ADDRESS, apiErrorToast, relTime, toast } from '../ui.jsx'

const PLAN_TITLES = {
  stage: 'Проверка этапа',
  repair: 'Ремонт под контролем',
  house: 'Дом под контролем',
  monthly: 'Объект помесячно',
  company: 'Компания',
}

/** «Chrome · Windows» из строки User-Agent — для истории входов (сырая строка длинная и неинформативная). */
export function browserLabel(ua = '') {
  const b = /Edg\//.test(ua) ? 'Edge' : /YaBrowser/.test(ua) ? 'Яндекс Браузер' : /OPR\//.test(ua) ? 'Opera'
    : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : ''
  const os = /Windows/.test(ua) ? 'Windows' : /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iOS'
    : /Mac OS X/.test(ua) ? 'macOS' : /Linux/.test(ua) ? 'Linux' : ''
  return [b, os].filter(Boolean).join(' · ') || (ua ? ua.slice(0, 40) : 'неизвестно')
}

function PasswordInput({ value, onChange, show, label, autoComplete = 'new-password' }) {
  return (
    <label>
      {label}
      <input type={show ? 'text' : 'password'} value={value} onChange={(e) => onChange(e.target.value)} autoComplete={autoComplete} required />
    </label>
  )
}

export default function AccountSettings({ user }) {
  const isAdmin = user.role === 'admin'
  const [me, setMe] = useState(null)
  const [logins, setLogins] = useState(null)

  const loadMe = useCallback(() => {
    api('/crm/me').then(setMe).catch(apiErrorToast)
    api('/crm/me/logins').then(setLogins).catch(() => setLogins(null))
  }, [])
  useEffect(loadMe, [loadMe])

  return (
    <>
      <ProfileTile me={me} onChanged={loadMe} />
      <SecurityTile logins={logins} />
      {isAdmin && <AdminSettingsTile mailAvailable={me?.mailAvailable} />}
    </>
  )
}

function ProfileTile({ me, onChanged }) {
  const [name, setName] = useState('')
  const [actId, setActId] = useState({ fullName: '', position: '' })
  const [email, setEmail] = useState({ newEmail: '', currentPassword: '' })
  const [pw, setPw] = useState({ currentPassword: '', newPassword: '', newPassword2: '' })
  const [show, setShow] = useState(false)
  const [busy, setBusy] = useState('')
  const [msg, setMsg] = useState({ email: '', pw: '' })

  useEffect(() => { if (me) { setName(me.name); setActId({ fullName: me.fullName || '', position: me.position || '' }) } }, [me])
  if (!me) return <section className="tile"><div className="skeleton" /></section>

  const saveName = async (e) => {
    e.preventDefault()
    setBusy('name')
    try { await api('/crm/me', { method: 'PATCH', body: { name } }); toast('Имя сохранено'); onChanged() } catch (err) { apiErrorToast(err) } finally { setBusy('') }
  }

  const saveActId = async (e) => {
    e.preventDefault()
    setBusy('actid')
    try { await api('/crm/me', { method: 'PATCH', body: actId }); toast('ФИО и должность сохранены'); onChanged() } catch (err) { apiErrorToast(err) } finally { setBusy('') }
  }

  const changeEmail = async (e) => {
    e.preventDefault()
    setBusy('email'); setMsg((m) => ({ ...m, email: '' }))
    try {
      await api('/crm/me/email', { method: 'POST', body: email })
      setMsg((m) => ({ ...m, email: `Письмо со ссылкой отправлено на ${email.newEmail}. Email сменится после подтверждения (30 минут); на текущий адрес ушло уведомление.` }))
      setEmail({ newEmail: '', currentPassword: '' })
    } catch (err) {
      const code = err.data?.error
      const text = code === 'forbidden' ? WRONG_ADDRESS : code === 'wrong_password' ? 'Текущий пароль неверный.'
        : code === 'mail_unavailable' ? 'Почта сервера не настроена — сменить email с подтверждением сейчас нельзя.'
        : code === 'mail_failed' ? 'Не удалось отправить письмо на новый адрес. Проверьте адрес и попробуйте позже.'
        : code === 'email_taken' ? 'Такой email уже используется.'
        : code === 'bad_input' ? 'Проверьте адрес: он должен быть корректным и отличаться от текущего.'
        : err.kind === 'throttled' ? 'Слишком много попыток. Подождите немного.' : 'Не удалось выполнить запрос.'
      setMsg((m) => ({ ...m, email: text }))
    } finally { setBusy('') }
  }

  const changePassword = async (e) => {
    e.preventDefault()
    if (pw.newPassword !== pw.newPassword2) return setMsg((m) => ({ ...m, pw: 'Новые пароли не совпадают.' }))
    setBusy('pw'); setMsg((m) => ({ ...m, pw: '' }))
    try {
      await api('/crm/me/password', { method: 'POST', body: pw })
      setPw({ currentPassword: '', newPassword: '', newPassword2: '' })
      toast('Пароль изменён, остальные сессии завершены')
    } catch (err) {
      const code = err.data?.error
      const text = code === 'forbidden' ? WRONG_ADDRESS : code === 'wrong_password' ? 'Текущий пароль неверный.'
        : code === 'weak_password' ? (PASSWORD_REASONS[err.data.reason] || 'Пароль не подходит.')
        : code === 'mismatch' ? 'Новые пароли не совпадают.'
        : err.kind === 'throttled' ? 'Слишком много попыток. Подождите немного.' : 'Не удалось сменить пароль.'
      setMsg((m) => ({ ...m, pw: text }))
    } finally { setBusy('') }
  }

  return (
    <section className="tile" aria-label="Мой профиль">
      <div className="tile-title"><span className="tile-num">00</span><h2>Мой профиль</h2></div>

      <form className="crm-form" onSubmit={saveName}>
        <label>Имя<input value={name} onChange={(e) => setName(e.target.value)} maxLength={100} required /></label>
        <div className="crm-form-actions"><button type="submit" className="btn" disabled={busy === 'name' || name.trim() === me.name}>Сохранить имя</button></div>
      </form>

      <h3 style={{ margin: '14px 0 6px', fontSize: 14 }}>Для актов об уничтожении персональных данных</h3>
      <div className="crm-cap">
        В акте пишется, кто удалил данные: фамилия, имя, отчество и должность (приказ Роскомнадзора № 179). Пока они не заполнены,
        акт с вашим удалением нельзя отметить подписанным.
      </div>
      <form className="crm-form" onSubmit={saveActId}>
        <label>ФИО полностью<input value={actId.fullName} maxLength={200} placeholder="Иванов Иван Иванович" onChange={(e) => setActId({ ...actId, fullName: e.target.value })} /></label>
        <label>Должность<input value={actId.position} maxLength={200} placeholder="менеджер" onChange={(e) => setActId({ ...actId, position: e.target.value })} /></label>
        <div className="crm-form-actions">
          <button type="submit" className="btn" disabled={busy === 'actid' || (actId.fullName.trim() === (me.fullName || '') && actId.position.trim() === (me.position || ''))}>Сохранить ФИО и должность</button>
        </div>
      </form>

      <h3 style={{ margin: '14px 0 6px', fontSize: 14 }}>Email для входа: {me.email}</h3>
      {!me.mailAvailable && <div className="crm-cap">Почта сервера не настроена — смена email с подтверждением пока недоступна.</div>}
      <form className="crm-form" onSubmit={changeEmail}>
        <label>Новый email<input type="email" value={email.newEmail} onChange={(e) => setEmail({ ...email, newEmail: e.target.value })} required disabled={!me.mailAvailable} /></label>
        <label>Текущий пароль<input type="password" value={email.currentPassword} onChange={(e) => setEmail({ ...email, currentPassword: e.target.value })} autoComplete="current-password" required disabled={!me.mailAvailable} /></label>
        {msg.email && <p className="crm-cap" role="status">{msg.email}</p>}
        <div className="crm-form-actions"><button type="submit" className="btn" disabled={busy === 'email' || !me.mailAvailable}>Сменить email</button></div>
      </form>

      <h3 style={{ margin: '14px 0 6px', fontSize: 14 }}>Пароль</h3>
      <form className="crm-form" onSubmit={changePassword}>
        <PasswordInput label="Текущий пароль" value={pw.currentPassword} show={show} autoComplete="current-password" onChange={(v) => setPw({ ...pw, currentPassword: v })} />
        <PasswordInput label={`Новый пароль (от ${me.minPasswordLength} символов)`} value={pw.newPassword} show={show} onChange={(v) => setPw({ ...pw, newPassword: v })} />
        <PasswordInput label="Новый пароль ещё раз" value={pw.newPassword2} show={show} onChange={(v) => setPw({ ...pw, newPassword2: v })} />
        <label className="tariff-check"><input type="checkbox" checked={show} onChange={(e) => setShow(e.target.checked)} /> Показать пароли</label>
        <div className="crm-cap">Слишком распространённые пароли не принимаются. После смены остальные устройства выйдут, вам придёт письмо.</div>
        {msg.pw && <p className="field-error" role="alert">{msg.pw}</p>}
        <div className="crm-form-actions"><button type="submit" className="btn primary" disabled={busy === 'pw'}>Сменить пароль</button></div>
      </form>
    </section>
  )
}

function SecurityTile({ logins }) {
  const logoutAll = async () => {
    if (!window.confirm('Выйти на всех устройствах, включая это? Потребуется войти заново.')) return
    try {
      await api('/crm/me/logout-all', { method: 'POST' })
      window.location.assign('/crm')
    } catch (err) { apiErrorToast(err) }
  }
  return (
    <section className="tile" aria-label="Безопасность">
      <div className="tile-title"><span className="tile-num">00</span><h2>Безопасность</h2></div>
      <button className="btn danger" onClick={logoutAll}>Выйти на всех устройствах</button>
      <h3 style={{ margin: '14px 0 6px', fontSize: 14 }}>Последние входы</h3>
      {!logins && <div className="row-meta">История недоступна.</div>}
      {logins?.items.length === 0 && <div className="row-meta">Пока нет записей.</div>}
      {logins?.items.map((l) => (
        <div className="row-line" key={l.id}>
          <div>
            <div className="row-name">{browserLabel(l.user_agent)}</div>
            <div className="row-meta">{l.ip || 'IP неизвестен'} · {relTime(l.created_at)} · {new Date(l.created_at).toLocaleString('ru-RU')}</div>
          </div>
        </div>
      ))}
      {logins && <div className="crm-cap">Показаны последние {logins.items.length} из хранимых {logins.keepDays} дней. Увидели незнакомый вход — смените пароль и нажмите «Выйти на всех устройствах».</div>}
    </section>
  )
}

/** «12,4 МБ», «1,2 ГБ» — размер файлов человеческим языком. */
export function formatBytes(n) {
  const v = Number(n) || 0
  if (v < 1024 * 1024) return `${Math.max(0, Math.round(v / 1024))} КБ`
  if (v < 1024 * 1024 * 1024) return `${(v / 1024 / 1024).toFixed(1).replace('.', ',')} МБ`
  return `${(v / 1024 / 1024 / 1024).toFixed(2).replace('.', ',')} ГБ`
}

/** Занятое место под фото (ADR-022): предупреждение с 80% от лимита хранилища — пора поднять тариф в Timeweb. */
function PhotoUsage({ photos }) {
  if (!photos) return null
  if (!photos.configured) return <div className="crm-cap">Хранилище фото не подключено (нет настроек S3) — сайт получает отказ и фото не шлёт.</div>
  const { count, bytes, limitBytes } = photos
  const share = limitBytes ? bytes / limitBytes : 0
  return (
    <>
      <div className="crm-cap">
        Фото: {count} шт., занято {formatBytes(bytes)}{limitBytes ? ` из ${formatBytes(limitBytes)} (лимит тарифа хранилища)` : ''}.
      </div>
      {share >= 0.8 && (
        <div className="field-error" role="alert">
          Хранилище заполнено на {Math.round(share * 100)}%. Когда оно кончится, заявки по-прежнему будут приниматься, но фото к ним прикрепляться не будут. Тариф хранилища в Timeweb (при включённом автоапгрейде он вырастет сам) нужно проверить, а новый объём — внести в переменную PHOTO_STORAGE_LIMIT_MB в настройках приложения.
        </div>
      )}
    </>
  )
}

/**
 * Версии объектов в бакете (ADR-036, вопрос сайта 1): пока они выключены, удалённый файл клиента не остаётся в хранилище
 * старой версией. CRM их не включает; включить можно только вручную в панели Timeweb, выключить потом уже нельзя — только
 * приостановить, и накопленные версии останутся.
 */
function StorageVersioning() {
  const [v, setV] = useState(null)
  useEffect(() => { api('/crm/storage/versioning').then(setV).catch(() => setV({ configured: true, status: null, error: 'error' })) }, [])
  if (!v || !v.configured) return null
  if (v.status === '') return <div className="crm-cap">История версий файлов в хранилище: выключена — удалённые файлы не остаются в бакете. Так и должно быть.</div>
  if (v.status === 'Enabled' || v.status === 'Suspended') {
    return (
      <div className="field-error" role="alert">
        История версий файлов в хранилище: {v.status === 'Enabled' ? 'включена' : 'приостановлена'}. Удалённые файлы клиентов остаются в бакете
        старыми версиями — это расходится с обещанием удалить данные. Выключить её нельзя, только приостановить; накопленные версии нужно
        удалить вручную в панели Timeweb (Хранилище → бакет). Напишите разработчику.
      </div>
    )
  }
  return <div className="crm-cap">История версий файлов в хранилище: не удалось проверить. Проверьте вручную: Timeweb → Хранилище → бакет → Настройки — должно быть «История версий отключена».</div>
}

const ACT_LABELS = {
  operator: ['Оператор (как в уведомлении в Роскомнадзор)', 'ИП Иванов Иван Иванович, ИНН 000000000000'],
  address: ['Адрес оператора', 'г. Санкт-Петербург, …'],
  processor: ['Лицо, обрабатывающее данные по поручению: наименование, адрес', 'хостинг-провайдер из договора: наименование, ИНН, адрес'],
  signerName: ['Кто подписывает акты — ФИО', 'Иванов Иван Иванович'],
  signerPosition: ['Должность подписывающего', 'индивидуальный предприниматель'],
  autoName: ['Ответственный за автоматическое удаление — ФИО (пусто — тот, кто подписывает)', 'Иванов Иван Иванович'],
  autoPosition: ['Должность ответственного за автоматическое удаление', 'индивидуальный предприниматель'],
}

function AdminSettingsTile({ mailAvailable }) {
  const [s, setS] = useState(null)
  const [busy, setBusy] = useState(false)
  const load = useCallback(() => { api('/crm/settings').then(setS).catch(apiErrorToast) }, [])
  useEffect(load, [load])
  if (!s) return <section className="tile"><div className="skeleton" /></section>

  const save = async (e) => {
    e.preventDefault()
    setBusy(true)
    try {
      const res = await api('/crm/settings', { method: 'PATCH', body: { notify: s.notify, clientMail: s.clientMail, reminderDays: s.reminderDays, freeLinkDays: s.freeLinkDays, act: s.act } })
      setS((x) => ({ ...x, ...res }))
      toast('Настройки сохранены')
    } catch (err) {
      if (err.data?.error === 'bad_input') toast('Проверьте числа: напоминания — 1…365 дней, срок кабинета Free — 1…90', 'error')
      else apiErrorToast(err)
    } finally { setBusy(false) }
  }

  return (
    <section className="tile" aria-label="Уведомления и сроки">
      <div className="tile-title"><span className="tile-num">00</span><h2>Уведомления и сроки</h2></div>
      <form className="crm-form" onSubmit={save}>
        <h3 style={{ margin: '0 0 2px', fontSize: 14 }}>Каналы уведомлений о заявках</h3>
        <label className="tariff-check"><input type="checkbox" checked={s.notify.telegram} onChange={(e) => setS({ ...s, notify: { ...s.notify, telegram: e.target.checked } })} /> Telegram</label>
        <label className="tariff-check"><input type="checkbox" checked={s.notify.max} onChange={(e) => setS({ ...s, notify: { ...s.notify, max: e.target.checked } })} /> MAX</label>
        <div className="crm-cap">Выключенный канал ничего не получает и не копит очередь — при включении старые уведомления не придут. Тексты по-прежнему без персональных данных.</div>

        <h3 style={{ margin: '10px 0 2px', fontSize: 14 }}>Письма клиентам</h3>
        <label className="tariff-check">
          <input type="checkbox" checked={Boolean(s.clientMail?.enabled)} onChange={(e) => setS({ ...s, clientMail: { ...s.clientMail, enabled: e.target.checked } })} />
          Писать клиентам на почту: «Отчёт готов» и «Пришлите фото этапа»
        </label>
        <div className="crm-cap">
          Включайте только после того, как сайт подтвердит, что новая редакция политики персональных данных выложена. В письме — только имя
          и личная ссылка в кабинет; уходит на почту, которую клиент указал сам, если есть его согласие и он не просил не писать.
          Пока выключено — письма не копятся и потом не придут.
        </div>

        <h3 style={{ margin: '10px 0 2px', fontSize: 14 }}>За сколько дней напоминать о конце тарифа</h3>
        {Object.entries(PLAN_TITLES).map(([plan, title]) => (
          <label key={plan}>
            {title} (по умолчанию {s.defaults.reminderDays[plan]})
            <input type="number" min="1" max="365" value={s.reminderDays[plan]} required
              onChange={(e) => setS({ ...s, reminderDays: { ...s.reminderDays, [plan]: e.target.value === '' ? '' : Number(e.target.value) } })} />
          </label>
        ))}

        <h3 style={{ margin: '10px 0 2px', fontSize: 14 }}>Кабинет клиента</h3>
        <label>
          Срок ссылки Free, дней (по умолчанию {s.defaults.freeLinkDays})
          <input type="number" min="1" max="90" value={s.freeLinkDays} required onChange={(e) => setS({ ...s, freeLinkDays: e.target.value === '' ? '' : Number(e.target.value) })} />
        </label>
        <div className="crm-cap">Действует для новых ссылок; уже выданные сохраняют свой срок.</div>
        <h3 style={{ margin: '10px 0 2px', fontSize: 14 }}>Акты об уничтожении персональных данных</h3>
        <div className="crm-cap">
          Реквизиты попадают в каждый акт (приказ Роскомнадзора № 179). Без них акт нельзя отметить подписанным. Пишите так же, как в
          уведомлении в Роскомнадзор. Лицо по поручению — тот, кто обрабатывает данные по вашему поручению (хостинг-провайдер из
          договора); если такого лица нет, напишите «не привлекалось». Ответственный за автоматическое удаление назван в актах ночной
          уборки и отвязки входа самим клиентом: программа — не лицо.
        </div>
        {Object.entries(ACT_LABELS).map(([key, [label, hint]]) => (
          <label key={key}>
            {label}
            <input value={s.act?.[key] ?? ''} maxLength={300} placeholder={hint}
              onChange={(e) => setS({ ...s, act: { ...s.act, [key]: e.target.value } })} />
          </label>
        ))}
        <h3 style={{ margin: '10px 0 2px', fontSize: 14 }}>Фото из заявок</h3>
        <PhotoUsage photos={s.photos} />
        <StorageVersioning />
        {mailAvailable === false && <div className="crm-cap">Почта сервера (SMTP) не настроена: восстановление пароля и смена email по письму недоступны.</div>}
        <div className="crm-form-actions"><button type="submit" className="btn primary" disabled={busy}>{busy ? 'Сохраняем…' : 'Сохранить'}</button></div>
      </form>
    </section>
  )
}
