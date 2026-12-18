import { useCallback, useEffect, useState } from 'react'
import { Link, useParams } from 'react-router-dom'
import { api } from '../api.js'
import { apiErrorToast, toast } from '../ui.jsx'

// Акт об уничтожении персональных данных (ADR-036, приказ Роскомнадзора № 179). Страница — сам документ: «Печать / сохранить
// PDF» печатает только лист акта (правила @media print в crm.css), меню CRM и кнопки на бумагу не попадают. Подписывает
// владелец — усиленной электронной подписью (файл PDF) или на бумаге; CRM только отмечает, что акт подписан, и хранит его 3 года.
export const ruDate = (iso) => {
  const d = String(iso || '').slice(0, 10)
  return d.length === 10 ? `${d.slice(8, 10)}.${d.slice(5, 7)}.${d.slice(0, 4)}` : d
}
// Время журнала — по Москве, как и дата акта.
const mskTime = (iso) => {
  const t = new Date(iso)
  if (Number.isNaN(t.getTime())) return String(iso || '')
  return t.toLocaleString('ru-RU', { timeZone: 'Europe/Moscow', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' })
}

export default function ActPage({ user }) {
  const { id } = useParams()
  const [act, setAct] = useState(null)
  const [missing, setMissing] = useState(false)
  const [methods, setMethods] = useState({})
  const [busy, setBusy] = useState(false)
  const isAdmin = user?.role === 'admin'

  const load = useCallback(() => {
    api(`/crm/acts/${id}`).then((r) => { setAct(r.item); setMethods(r.signMethods || {}) }).catch((err) => {
      if (err.status === 404) setMissing(true)
      else apiErrorToast(err)
    })
  }, [id])
  useEffect(() => { if (isAdmin) load() }, [load, isAdmin])

  if (!isAdmin) return <div className="empty">Акты видит только администратор.</div>
  if (missing) return <div className="empty">Акт не найден — возможно, срок его хранения (3 года) истёк. <Link to="/crm/privacy" className="btn">К правам ПДн</Link></div>
  if (!act) return <div className="tile"><div className="skeleton" /><div className="skeleton" style={{ width: '60%' }} /></div>

  const signer = act.signer || {}
  // Готовность считает сервер (acts.js, readiness): реквизиты, лицо по поручению, ФИО и должность всех, кто удалял.
  const signerReady = Boolean(act.ready)
  const performers = act.performers || []
  const unnamed = performers.filter((p) => p.missing)

  const sign = async (method) => {
    if (!window.confirm(`Отметить акт № ${act.id} подписанным ${methods[method]}?\n\nСначала подпишите сам документ. Отметку снять будет нельзя.`)) return
    setBusy(true)
    try {
      await api(`/crm/acts/${act.id}/sign`, { method: 'POST', body: { method } })
      toast('Акт отмечен подписанным, задача закрыта')
      load()
    } catch (err) {
      if (err.data?.error === 'signer_required') toast('Заполните реквизиты оператора, лица по поручению и подписанта в «Настройках»', 'error')
      else if (err.data?.error === 'performer_required') toast('Не заполнены ФИО и должность того, кто удалял данные', 'error')
      else if (err.data?.error === 'already_signed') { toast('Акт уже отмечен подписанным', 'error'); load() }
      else apiErrorToast(err)
    } finally { setBusy(false) }
  }

  const items = act.items || []
  const kinds = new Set((act.cards || []).map((c) => c?.kind || 'card'))
  const subjectText = act.subject || (!items.length ? '—'
    : kinds.size === 1 && kinds.has('free') ? 'Клиенты приложения NVizor (тариф Free): номера записей — в таблице ниже; имена и телефоны удалены вместе с записями'
    : kinds.size === 1 && kinds.has('binding') ? 'Клиенты — владельцы карточек CRM, номера карточек — в таблице ниже'
    : kinds.size === 1 && kinds.has('deal') ? 'Клиенты — владельцы карточек CRM, номера сделок и карточек — в таблице ниже (сведения сделок удалены вместе со сделками)'
    : 'Клиенты, номера карточек CRM — в таблице ниже (имена и контакты удалены вместе с карточками)')
  return (
    <>
      <div className="crm-head no-print">
        <div>
          <h1 className="crm-h1">Акт № {act.id}</h1>
          <div className="crm-sub">
            {act.signedAt ? `подписан ${act.signedMethodText} · ${ruDate(act.signedAt)}` : 'не подписан'} · хранить до {ruDate(act.keepUntil)}
          </div>
        </div>
        <div className="crm-head-actions">
          <Link to="/crm/privacy" className="btn">← Права ПДн</Link>
          <button className="btn primary" onClick={() => window.print()} disabled={!signerReady}
            title={signerReady ? 'Открыть печать: можно распечатать или сохранить в PDF' : 'Сначала заполните реквизиты в «Настройках»'}>
            Печать / сохранить PDF
          </button>
        </div>
      </div>

      {!signerReady && act.missing === 'signer_required' && (
        <div className="field-error no-print" role="alert" style={{ marginBottom: 12 }}>
          В акте нет реквизитов оператора, лица по поручению или подписанта. Заполните их в <Link to="/crm/settings">«Настройках»</Link> →
          «Акты об уничтожении персональных данных» — без них акт нельзя распечатать и отметить подписанным.
        </div>
      )}
      {!signerReady && act.missing === 'performer_required' && (
        <div className="field-error no-print" role="alert" style={{ marginBottom: 12 }}>
          Не заполнены ФИО и должность того, кто удалял данные:{' '}
          {unnamed.map((p) => (p.kind === 'system' ? 'ответственный за автоматическое удаление («Настройки»)' : `${p.staff || 'сотрудник'} (его профиль: «Настройки» → «Мой профиль»)`)).join('; ')}.
          Без них акт нельзя распечатать и отметить подписанным.
        </div>
      )}

      <article className="tile act-doc" aria-label={`Акт об уничтожении персональных данных № ${act.id}`}>
        <h2 className="act-title">АКТ № {act.id}<br />об уничтожении персональных данных</h2>
        <div className="act-date">{ruDate(act.actDate)}</div>

        <dl className="act-fields">
          <dt>Оператор</dt>
          <dd>{signer.operator || '— не заполнено —'}{signer.address ? `, адрес: ${signer.address}` : ''}</dd>

          <dt>Лицо, обрабатывающее персональные данные по поручению оператора</dt>
          <dd>{signer.processor || '— не заполнено —'}</dd>

          <dt>Субъект персональных данных</dt>
          <dd>{subjectText}</dd>

          <dt>Причина уничтожения</dt>
          <dd>{act.reasonText}</dd>

          <dt>Категории уничтоженных персональных данных</dt>
          <dd><ul>{(act.categories || []).map((c) => <li key={c}>{c}</li>)}</ul></dd>

          <dt>Информационная система персональных данных</dt>
          <dd><ul>{(act.systems || []).map((s) => <li key={s}>{s}</li>)}</ul></dd>

          <dt>Способ уничтожения</dt>
          <dd>{act.method}</dd>

          <dt>Дата уничтожения</dt>
          <dd>{ruDate(act.actDate)}{items.length > 1 ? ` (записей: ${items.length})` : ''}</dd>

          <dt>Уничтожение выполнил{performers.length > 1 ? 'и' : ''}</dt>
          <dd>
            <ul>
              {performers.map((p, i) => (
                <li key={i}>{p.fullName || '— ФИО не заполнено —'}, {p.position || '— должность не заполнена —'} — {p.role}</li>
              ))}
            </ul>
          </dd>

          {act.note ? (<><dt>Примечание</dt><dd>{act.note}</dd></>) : null}
        </dl>

        {items.length > 0 && (
          <>
            <h3 className="act-sub">Что уничтожено</h3>
            <div className="act-log-wrap">
              <table className="act-log act-items">
                <thead><tr><th>Запись</th><th>Время удаления (МСК)</th><th>Категории</th></tr></thead>
                <tbody>
                  {items.map((it, i) => (
                    <tr key={i}>
                      <td>{it.label}</td>
                      <td data-label="Удалено">{it.erasedAt || ruDate(act.actDate)}</td>
                      <td data-label="Категории">{it.categories.length ? it.categories.join('; ') : 'см. перечень выше'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}

        <h3 className="act-sub">Выгрузка из журнала регистрации событий CRM</h3>
        <div className="act-log-wrap">
          <table className="act-log">
            <thead><tr><th>Дата и время (МСК)</th><th>Кто</th><th>Событие</th></tr></thead>
            <tbody>
              {(act.log || []).length === 0 && <tr><td colSpan={3}>записей нет</td></tr>}
              {(act.log || []).map((e, i) => (
                <tr key={i}>
                  <td>{mskTime(e.at)}</td>
                  <td data-label="Кто">{e.by === 'system' ? 'CRM (автоматически)' : e.by}</td>
                  <td>{e.action}{e.detail ? ` — ${e.detail}` : ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        {(act.signatures || []).map((s, i) => (
          <div className="act-sign-block" key={i}>
            <div className="act-sign-role">{s.role}</div>
            <div className="act-sign">
              <div>{s.position || 'должность'}</div>
              <div className="act-sign-line">{act.signedMethod === 'ep' ? 'подписано усиленной электронной подписью' : '_______________'}</div>
              <div>{s.fullName || 'ФИО'}</div>
            </div>
          </div>
        ))}
        <div className="act-foot">Акт хранится 3 года с даты уничтожения — до {ruDate(act.keepUntil)}. Идентификатор: {act.uid}</div>
      </article>

      {!act.signedAt && (
        <div className="tile no-print" style={{ marginTop: 14 }}>
          <div className="tile-title"><h2>Подписание</h2></div>
          <div className="crm-cap">
            Подпишите акт одним из способов: сохраните PDF и подпишите его усиленной электронной подписью (файл подписи храните рядом
            с PDF) или распечатайте и подпишите от руки. Затем отметьте здесь, как подписан, — задача «Подписать акт» закроется.
          </div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 10 }}>
            {Object.entries(methods).map(([k, label]) => (
              <button key={k} className="btn" disabled={busy || !signerReady} onClick={() => sign(k)}>Подписан {label}</button>
            ))}
          </div>
        </div>
      )}
    </>
  )
}
