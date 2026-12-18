import { useCallback, useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { api, repo } from '../api.js'
import { Modal, apiErrorToast, fmtDate, onRefresh, relTime, toast } from '../ui.jsx'
import { ruDate } from './ActPage.jsx'

// Итоги закрытия (коды — PD_OUTCOMES в server/app.js): «Исполнено» и «Отказ» предлагают каждый свои. «Данные удалены» ставит
// сам сервер при удалении — в списке его нет.
const DONE_OUTCOMES = ['provided', 'corrected', 'stopped', 'no_data', 'duplicate', 'other']
const REJECT_OUTCOMES = ['not_verified', 'legal_hold', 'no_data', 'duplicate', 'other']

// Записи NVizor Free без карточки (ADR-038): отказы сервера по-человечески; подтверждать без карточки — только звонком или сообщением.
const FREE_ERRORS = {
  bad_phone: 'Не похоже на номер телефона — нужны 10 цифр после +7',
  no_free_records: 'Записей NVizor Free с этим номером нет',
  free_has_card: 'С этим номером есть карточка клиента — выберите её: записи NVizor удаляются вместе с ней',
  free_wrong_project: 'Записи NVizor Free бывают только у запросов проекта «Невариум Визор»',
  contact_and_free: 'Запрос уже привязан к карточке — записи NVizor удалятся вместе с ней',
}
const FREE_VERIFY = ['call', 'message']
// «8 (921) 000-00-01» в тексте заявителя → поле ввода; ключ записей — последние 10 цифр.
const phoneFromRequester = (s) => {
  const d = String(s || '').replace(/\D/g, '')
  return d.length >= 10 && !String(s).includes('@') ? `+7${d.slice(-10)}` : ''
}
const fmtFreePhone = (k) => (k ? `+7 ${k.slice(0, 3)} ${k.slice(3, 6)}-${k.slice(6, 8)}-${k.slice(8)}` : '')

// Раздел исполняет обещание политики ПДн: запрос субъекта → срок 10 рабочих дней →
// удаление данных клиента (ADR-035; раньше — обезличивание). Срок жёсткий и юридический, поэтому просроченные показываем первыми
// и красным: пропущенный срок — это повод для жалобы в Роскомнадзор.
export default function Privacy({ user }) {
  const isAdmin = user.role === 'admin'
  const [data, setData] = useState(null)
  const [kinds, setKinds] = useState({})
  const [verifyMethods, setVerifyMethods] = useState({})
  const [outcomes, setOutcomes] = useState({})
  const [closing, setClosing] = useState(null) // { row, status: 'done' | 'rejected' }
  const [acts, setActs] = useState(null)
  // Выбранный в строке способ подтверждения личности — по id запроса, до нажатия кнопки.
  const [verifyDraft, setVerifyDraft] = useState({})
  const [today, setToday] = useState('')
  const [contacts, setContacts] = useState([])
  const [modal, setModal] = useState(null)
  const [audit, setAudit] = useState(null)
  const [showAudit, setShowAudit] = useState(false)

  const load = useCallback(() => {
    api('/crm/pd-requests')
      .then((r) => {
        setData(r.items)
        setKinds(r.kinds)
        setVerifyMethods(r.verifyMethods ?? {})
        setOutcomes(r.outcomes ?? {})
        setToday(r.today)
      })
      .catch(apiErrorToast)
    repo.list('contacts').then((r) => setContacts(r.items)).catch(() => setContacts([]))
    if (isAdmin) api('/crm/acts').then(setActs).catch(apiErrorToast)
  }, [isAdmin])
  useEffect(load, [load])
  useEffect(() => onRefresh(load), [load])

  const loadAudit = () => {
    setShowAudit((v) => !v)
    if (!audit) api('/crm/audit').then((r) => setAudit(r.items)).catch(apiErrorToast)
  }

  const OPEN_STATUSES = ['new', 'pending_unverified']
  const open = useMemo(
    () => (data ?? []).filter((r) => OPEN_STATUSES.includes(r.status)).sort((a, b) => a.due_date.localeCompare(b.due_date)),
    [data]
  )
  const closed = useMemo(() => (data ?? []).filter((r) => !OPEN_STATUSES.includes(r.status)), [data])
  const overdue = open.filter((r) => today && r.due_date < today).length

  const resolve = async (row, { erase, outcome }) => {
    if (erase && !window.confirm(row.contact_id
      ? `Удалить все данные клиента «${row.contact_name}» и закрыть запрос?\n\nБудут удалены карточка, сделки, действия и переписка, задачи, согласия, фото и файлы, тарифы и ссылки в кабинет. В итогах главной останется только число сделок (проект, квартал, стадия). Составится акт об уничтожении — его нужно подписать. Отменить это будет нельзя.`
      : `Удалить все записи NVizor Free с номером ${fmtFreePhone(row.free_phone)} (${row.free_count ?? 0}) и закрыть запрос?\n\nЗаписи исчезнут и из CRM, и из поиска приложения NVizor. Составится акт об уничтожении по этому запросу — его нужно подписать. Отменить это будет нельзя.`
    )) return false
    try {
      const res = await api(`/crm/pd-requests/${row.id}`, { method: 'PATCH', body: erase ? { status: 'done', erase } : { status: 'done', outcome } })
      toast(res.erased ? `${row.contact_id ? 'Данные клиента удалены' : 'Записи NVizor Free удалены'}, запрос закрыт${res.actId ? `. Акт № ${res.actId} — подпишите его ниже` : ''}` : 'Запрос закрыт')
      load()
      return true
    } catch (err) {
      if (err.data?.error === 'no_contact') toast('Сначала укажите, кто из контактов это', 'error')
      else if (FREE_ERRORS[err.data?.error]) toast(FREE_ERRORS[err.data.error], 'error')
      else if (err.data?.error === 'kind_not_erasable') toast('Для такого вида запроса удаление не нужно', 'error')
      else if (err.data?.error === 'not_verified') toast('Сначала подтвердите личность отправителя', 'error')
      // Контакт перенесли в другой проект после того, как запрос к нему привязали:
      // сервер сверяет проект заново под блокировкой и отказывает. Без этой ветки
      // сотрудник видел бы «Ошибка сервера» на своё же законное действие.
      else if (err.data?.error === 'bad_reference') toast('Контакт перенесён в другой проект — переприкрепите запрос', 'error')
      else apiErrorToast(err)
      return false
    }
  }

  // Запрос с сайта не подтверждает, что его отправил сам владелец данных — веб-форма
  // доступна кому угодно, знающему чужой email/телефон. Подтверждение — по каналу,
  // УЖЕ СОХРАНЁННОМУ в карточке контакта в CRM, а не по тому, что указано в форме
  // (иначе подтверждение получит тот, кто прислал запрос, будь он вообще посторонним).
  const verify = async (row) => {
    const method = verifyDraft[row.id]
    if (!method) return toast('Выберите, как подтвердили личность', 'error')
    const where = row.contact_id ? 'по контакту ИЗ КАРТОЧКИ в CRM' : `по номеру из записей NVizor Free (${fmtFreePhone(row.free_phone)})`
    if (!window.confirm(`Подтвердите: вы связались с человеком ${where} (не по тому, что указан в форме) — способ: «${verifyMethods[method]}» — и убедились, что запрос от него?`)) return
    try {
      await api(`/crm/pd-requests/${row.id}`, { method: 'PATCH', body: { status: 'new', verify_method: method } })
      toast('Личность подтверждена, запрос можно исполнять')
      load()
    } catch (err) {
      if (err.data?.error === 'bad_reference') toast('Контакт перенесён в другой проект — переприкрепите запрос', 'error')
      else if (err.data?.error === 'no_contact') toast('Сначала укажите, кто из контактов это', 'error')
      else if (err.data?.error === 'verify_method_required') toast('Выберите, как подтвердили личность', 'error')
      else apiErrorToast(err)
    }
  }

  // «подтверждено: звонок · Александр · 2 часа назад» — кто и как, для журнала и проверки.
  const verifiedLine = (row) => {
    if (!row.verified_at) return null
    const how = row.verified_method === 'manual' ? 'заведён вручную' : verifyMethods[row.verified_method] || 'способ не записан'
    return `подтверждено: ${how}${row.verified_by_name ? ` · ${row.verified_by_name}` : ''} · ${relTime(row.verified_at)}`
  }

  const reject = async (row, outcome) => {
    try {
      await api(`/crm/pd-requests/${row.id}`, { method: 'PATCH', body: { status: 'rejected', outcome } })
      toast('Запрос отмечен как отклонённый')
      load()
      return true
    } catch (err) { apiErrorToast(err); return false }
  }

  const linkContact = async (row, contactId) => {
    try {
      await api(`/crm/pd-requests/${row.id}`, { method: 'PATCH', body: { contact_id: contactId || null } })
      load()
    } catch (err) {
      if (FREE_ERRORS[err.data?.error]) toast(FREE_ERRORS[err.data.error], 'error')
      else apiErrorToast(err)
    }
  }

  // Карточки нет, а есть записи NVizor Free (ADR-038): привязать их к запросу по телефону. Номер — тот, что назвал заявитель.
  const [freeDraft, setFreeDraft] = useState({})
  const linkFree = async (row, phone) => {
    try {
      await api(`/crm/pd-requests/${row.id}`, { method: 'PATCH', body: { free_phone: phone || null } })
      if (phone) toast('Записи NVizor Free привязаны. Подтвердите личность звонком или сообщением на этот номер')
      load()
    } catch (err) {
      if (FREE_ERRORS[err.data?.error]) toast(FREE_ERRORS[err.data.error], 'error')
      else apiErrorToast(err)
    }
  }

  return (
    <>
      <div className="crm-head">
        <div>
          <h1 className="crm-h1">Права ПДн</h1>
          <div className="crm-sub">
            {data ? `${open.length} в работе${overdue ? ` · ${overdue} просрочено` : ''} · срок по закону 10 рабочих дней` : ' '}
          </div>
        </div>
        <button className="btn primary" onClick={() => setModal({})}>+ Запрос</button>
      </div>

      <div className="tile">
        {!data && <><div className="skeleton" /><div className="skeleton" style={{ width: '65%' }} /></>}
        {data && open.length === 0 && (
          <div className="empty">
            Открытых запросов нет.<br />
            Запросы приходят формой с сайтов или заводятся вручную, если человек написал на почту.
          </div>
        )}
        {open.map((row) => {
          const late = today && row.due_date < today
          return (
            <div className="row-line pd-row" key={row.id} style={late ? { borderLeft: '3px solid var(--danger, #e5484d)', paddingLeft: 10 } : undefined}>
              <div style={{ minWidth: 0 }}>
                <div className="row-name">
                  {kinds[row.kind] ?? row.kind}
                  {row.status === 'pending_unverified' && (
                    <span className="row-meta" style={{ color: 'var(--danger, #e5484d)' }}> · личность не подтверждена</span>
                  )}
                  {row.anonymized_at ? <span className="row-meta"> · обезличен ранее</span> : null}
                </div>
                <div className="row-meta">
                  {row.requester || '—'}
                  {row.contact_id ? (
                    <> · <Link to={`/crm/contacts/${row.contact_id}`}>{row.contact_name}</Link></>
                  ) : row.free_phone ? (
                    <> · записи NVizor Free: <b>{row.free_count ?? 0}</b> ({fmtFreePhone(row.free_phone)}, карточки нет)</>
                  ) : (
                    <> · <b>клиент не сопоставлен</b></>
                  )}
                  {row.project_name ? ` · ${row.project_name}` : ''}
                  {` · принят ${relTime(row.created_at)}`}
                </div>
                {row.note ? <div className="row-meta" style={{ whiteSpace: 'pre-wrap' }}>{row.note}</div> : null}
                {verifiedLine(row) ? <div className="row-meta">{verifiedLine(row)}</div> : null}
                {!row.contact_id && !row.free_phone && (
                  <select
                    className="crm-select pd-pick"
                    style={{ marginTop: 6, maxWidth: 260 }}
                    defaultValue=""
                    aria-label="Кто из контактов это"
                    onChange={(e) => linkContact(row, e.target.value)}
                  >
                    <option value="">— выбрать контакт —</option>
                    {contacts.map((c) => (
                      <option key={c.id} value={c.id}>{c.name}{c.email ? ` · ${c.email}` : ''}</option>
                    ))}
                  </select>
                )}
                {!row.contact_id && !row.free_phone && row.project_slug === 'nevarium-vizor' && (
                  <div className="pd-free-link">
                    <span className="row-meta">Карточки нет — только записи NVizor Free?</span>
                    <input
                      inputMode="tel"
                      placeholder="Телефон из записи NVizor"
                      aria-label="Телефон из записи NVizor Free"
                      value={freeDraft[row.id] ?? phoneFromRequester(row.requester)}
                      onChange={(e) => setFreeDraft((d) => ({ ...d, [row.id]: e.target.value }))}
                    />
                    <button className="btn" onClick={() => linkFree(row, freeDraft[row.id] ?? phoneFromRequester(row.requester))}>
                      Найти записи
                    </button>
                  </div>
                )}
                {!row.contact_id && row.free_phone && (
                  <button className="btn pd-free-unlink" onClick={() => linkFree(row, null)}>Отвязать записи NVizor</button>
                )}
              </div>
              <span className="pd-actions" style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                <span className={`task-due${late ? ' over' : ''}`}>
                  {late ? `просрочено · ${fmtDate(row.due_date)}` : `до ${fmtDate(row.due_date)}`}
                </span>
                {row.status === 'pending_unverified' ? (
                  row.contact_id || row.free_phone ? (
                    <>
                      <select
                        className="crm-select pd-pick"
                        style={{ minHeight: 32, fontSize: 12, maxWidth: 200 }}
                        value={verifyDraft[row.id] ?? ''}
                        onChange={(e) => setVerifyDraft((d) => ({ ...d, [row.id]: e.target.value }))}
                        aria-label="Как подтвердили личность"
                      >
                        <option value="">как подтвердили…</option>
                        {Object.entries(verifyMethods)
                          .filter(([k]) => row.contact_id || FREE_VERIFY.includes(k))
                          .map(([k, label]) => (
                            <option key={k} value={k}>{label} ({row.contact_id ? 'по контакту из карточки' : 'по номеру записей NVizor'})</option>
                          ))}
                      </select>
                      <button className="btn" style={{ minHeight: 32, fontSize: 12 }} disabled={!verifyDraft[row.id]} onClick={() => verify(row)}>
                        Подтвердить личность
                      </button>
                    </>
                  ) : (
                    <span className="row-meta">сначала сопоставьте контакт{row.project_slug === 'nevarium-vizor' ? ' или записи NVizor Free' : ''}</span>
                  )
                ) : (
                  isAdmin && ['delete', 'stop'].includes(row.kind) && (row.contact_id || row.free_phone) && (
                    <button className="btn danger" style={{ minHeight: 32, fontSize: 12 }} onClick={() => resolve(row, { erase: true })}>
                      Удалить данные и закрыть
                    </button>
                  )
                )}
                {row.status !== 'pending_unverified' && (
                  <button className="btn" style={{ minHeight: 32, fontSize: 12 }} onClick={() => setClosing({ row, status: 'done' })}>
                    Исполнено
                  </button>
                )}
                <button className="btn" style={{ minHeight: 32, fontSize: 12 }} onClick={() => setClosing({ row, status: 'rejected' })}>Отказ</button>
              </span>
            </div>
          )
        })}
      </div>

      {closed.length > 0 && (
        <div className="tile" style={{ marginTop: 14 }}>
          <div className="tile-title"><h2>Закрытые ({closed.length})</h2></div>
          <div className="crm-cap">Запрос хранится 3 года: после удаления данных — с даты удаления, остальные — с даты ответа. Потом CRM удаляет его сама.</div>
          {closed.map((row) => (
            <div className="row-line" key={row.id}>
              <div>
                <div className="row-name">{kinds[row.kind] ?? row.kind}</div>
                <div className="row-meta">
                  {row.requester || '—'} · {row.status === 'done' ? 'исполнен' : 'отказ'} {row.resolved_at ? relTime(row.resolved_at) : ''}
                  {row.outcome && outcomes[row.outcome] ? ` · ${outcomes[row.outcome]}` : ''}
                  {row.erased_at && row.outcome !== 'erased' ? ' · данные клиента удалены' : !row.erased_at && row.anonymized_at ? ' · контакт обезличен' : ''}
                  {verifiedLine(row) ? ` · ${verifiedLine(row)}` : ''}
                </div>
                {row.note ? <div className="row-meta" style={{ whiteSpace: 'pre-wrap' }}>{row.note}</div> : null}
              </div>
            </div>
          ))}
        </div>
      )}

      {isAdmin && <ActsTile acts={acts} />}

      {isAdmin && (
        <div className="tile" style={{ marginTop: 14 }}>
          <div className="tile-title"><h2>Журнал действий</h2></div>
          <div className="crm-cap">
            Кто и что менял в CRM. Хранится в базе, а не в логах сервера — логи теряются при обновлении приложения.
          </div>
          <button className="btn" style={{ minHeight: 32, fontSize: 12.5, marginTop: 10 }} onClick={loadAudit}>
            {showAudit ? 'Скрыть журнал' : 'Показать журнал'}
          </button>
          {showAudit && !audit && <div className="skeleton" style={{ marginTop: 10 }} />}
          {showAudit && audit && (
            <div style={{ marginTop: 10, maxHeight: 360, overflowY: 'auto' }}>
              {audit.length === 0 && <div className="empty">Пока пусто.</div>}
              {audit.map((a) => (
                <div className="row-line" key={a.id}>
                  <div>
                    <div className="row-name" style={{ fontSize: 13 }}>
                      {ACTION_LABEL[a.action] ?? a.action} · {a.entity}
                      {a.entity_id ? ` #${a.entity_id}` : ''}
                    </div>
                    <div className="row-meta">
                      {a.user_email || 'система'}
                      {a.detail ? ` · ${a.detail}` : ''}
                    </div>
                  </div>
                  <span className="row-meta">{relTime(a.created_at)}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {modal && <RequestModal kinds={kinds} contacts={contacts} onSaved={load} onClose={() => setModal(null)} />}
      {closing && (
        <CloseModal
          closing={closing}
          kinds={kinds}
          outcomes={outcomes}
          onSubmit={async (outcome) => {
            const ok = closing.status === 'done' ? await resolve(closing.row, { erase: false, outcome }) : await reject(closing.row, outcome)
            if (ok) setClosing(null)
          }}
          onClose={() => setClosing(null)}
        />
      )}
    </>
  )
}

/** Закрыть запрос: итог — из списка. Заметка запроса при закрытии стирается (ADR-036) — в ней могли быть лишние данные. */
function CloseModal({ closing, kinds, outcomes, onSubmit, onClose }) {
  const list = closing.status === 'done' ? DONE_OUTCOMES : REJECT_OUTCOMES
  const [outcome, setOutcome] = useState('')
  const [busy, setBusy] = useState(false)
  const submit = async (e) => {
    e.preventDefault()
    if (!outcome || busy) return
    setBusy(true)
    try { await onSubmit(outcome) } finally { setBusy(false) }
  }
  return (
    <Modal title={closing.status === 'done' ? 'Запрос исполнен' : 'Отказ по запросу'} onClose={onClose}>
      <form className="crm-form" onSubmit={submit}>
        <div className="crm-cap">
          {kinds[closing.row.kind] ?? closing.row.kind} · {closing.row.requester || 'заявитель не указан'}
        </div>
        <label>
          Итог
          <select value={outcome} onChange={(e) => setOutcome(e.target.value)} required autoFocus>
            <option value="">— выберите —</option>
            {list.filter((k) => outcomes[k]).map((k) => <option key={k} value={k}>{outcomes[k]}</option>)}
          </select>
        </label>
        <div className="crm-cap">
          Заметка запроса будет стёрта. В закрытом запросе останутся вид, итог, контакт заявителя и отметка о подтверждении личности —
          этого достаточно, чтобы показать, что запрос исполнен в срок.
        </div>
        <div className="crm-form-actions">
          <button type="button" className="btn" onClick={onClose}>Отмена</button>
          <button type="submit" className="btn primary" disabled={!outcome || busy}>{busy ? 'Сохраняем…' : 'Закрыть запрос'}</button>
        </div>
      </form>
    </Modal>
  )
}

/** Акты об уничтожении (ADR-036): неподписанные сверху; открыть — страница акта с печатью и отметкой о подписи. */
function ActsTile({ acts }) {
  if (!acts) return <div className="tile" style={{ marginTop: 14 }}><div className="skeleton" /></div>
  const items = [...acts.items].sort((a, b) => Number(Boolean(a.signedAt)) - Number(Boolean(b.signedAt)) || b.id - a.id)
  const unsigned = items.filter((a) => !a.signedAt).length
  return (
    <div className="tile acts-list" style={{ marginTop: 14 }} aria-label="Акты об уничтожении персональных данных">
      <div className="tile-title"><h2>Акты об уничтожении ({items.length}{unsigned ? `, не подписано: ${unsigned}` : ''})</h2></div>
      <div className="crm-cap">
        Акт составляется сам при каждом уничтожении данных клиента: удалении карточки, снятии привязки Яндекс ID / VK ID, удалении записи
        NVizor Free. По требованию — свой на каждый запрос, остальное — один акт за сутки на причину. Подпишите его (электронной подписью
        или на бумаге) и отметьте подписанным. Акты хранятся 3 года.
      </div>
      {!acts.signerReady && (
        <div className="field-error" role="alert" style={{ marginTop: 8 }}>
          Не заполнены реквизиты оператора, лица по поручению или подписанта — без них акты нельзя распечатать и подписать.{' '}
          <Link to="/crm/settings">Заполнить в «Настройках»</Link>
        </div>
      )}
      {acts.storage === false && (
        <div className="crm-cap" style={{ marginTop: 6 }}>Хранилище S3 не подключено — копии актов на случай восстановления базы не сохраняются.</div>
      )}
      {items.length === 0 && <div className="empty">Актов пока нет.</div>}
      {items.map((a) => (
        <div className="row-line" key={a.id}>
          <div style={{ minWidth: 0 }}>
            <div className="row-name">Акт № {a.id} от {ruDate(a.actDate)}</div>
            <div className="row-meta" style={{ overflowWrap: 'anywhere' }}>
              {a.reasonText}
              {a.subject ? ` · ${a.subject}` : a.cards?.length ? ` · записей: ${a.cards.length}` : ''}
              {!a.signedAt && a.missing === 'performer_required' ? ' · не заполнены ФИО и должность удалявшего' : ''}
            </div>
            <div className="row-meta">
              {a.signedAt ? `подписан ${a.signedMethodText} · ${ruDate(a.signedAt)}` : <b>не подписан</b>} · хранить до {ruDate(a.keepUntil)}
            </div>
          </div>
          <Link className="btn" style={{ minHeight: 32, fontSize: 12 }} to={`/crm/privacy/acts/${a.id}`}>{a.signedAt ? 'Открыть' : 'Открыть и подписать'}</Link>
        </div>
      ))}
    </div>
  )
}

const ACTION_LABEL = {
  create: 'создано',
  update: 'изменено',
  delete: 'удалено',
  anonymize: 'обезличено',
  merge: 'карточки объединены',
  view: 'открыт файл',
  send: 'письмо клиенту',
  import: 'импорт данных',
  'demo-clear': 'очистка демо',
  sign: 'акт подписан',
}

function RequestModal({ kinds, contacts, onSaved, onClose }) {
  const [kind, setKind] = useState('delete')
  const [requester, setRequester] = useState('')
  const [contactId, setContactId] = useState('')
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const submit = async (e) => {
    e.preventDefault()
    if (busy) return
    setBusy(true)
    setError('')
    try {
      const res = await api('/crm/pd-requests', { method: 'POST', body: { kind, requester, contact_id: contactId || null, note } })
      toast(`Запрос зарегистрирован, исполнить до ${fmtDate(res.due_date)}`)
      onSaved()
      onClose()
    } catch (err) {
      if (err.data?.error === 'bad_input') setError('Укажите, от кого запрос: адрес или контакт из базы.')
      else { apiErrorToast(err); setError('Не удалось сохранить.') }
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal title="Запрос по персональным данным" onClose={onClose}>
      <form className="crm-form" onSubmit={submit}>
        <label>
          Что просит
          <select value={kind} onChange={(e) => setKind(e.target.value)}>
            {Object.entries(kinds).map(([k, label]) => (
              <option key={k} value={k}>{label}</option>
            ))}
          </select>
        </label>
        <label>
          От кого (почта или телефон из письма)
          <input value={requester} onChange={(e) => setRequester(e.target.value)} placeholder="ivan@example.ru" />
        </label>
        <label>
          Кто это в базе (если нашли)
          <select value={contactId} onChange={(e) => setContactId(e.target.value)}>
            <option value="">— не сопоставлен —</option>
            {contacts.map((c) => (
              <option key={c.id} value={c.id}>{c.name}{c.email ? ` · ${c.email}` : ''}</option>
            ))}
          </select>
        </label>
        <label>
          Заметка
          <textarea rows={3} value={note} onChange={(e) => setNote(e.target.value)} placeholder="Текст обращения, если нужен" />
        </label>
        <div className="crm-cap">Срок исполнения посчитается сам — 10 рабочих дней от сегодня.</div>
        {error && <p className="field-error" role="alert">{error}</p>}
        <div className="crm-form-actions">
          <button type="button" className="btn" onClick={onClose}>Отмена</button>
          <button type="submit" className="btn primary" disabled={busy}>Зарегистрировать</button>
        </div>
      </form>
    </Modal>
  )
}
