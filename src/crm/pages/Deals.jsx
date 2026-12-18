import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { api, repo } from '../api.js'
import { WINBACK_CHANNEL_HINT } from '../winback.js'
import { EntityModal } from '../forms.jsx'
import { STAGES, TERMINAL_STAGES as TERMINAL } from '../../shared/stages.js'
import { ProjectBadge, ProjectFilter, useProjectFilter } from '../projects.jsx'
import { Modal, apiErrorToast, fmtMoney, onRefresh, toast } from '../ui.jsx'
import { TariffBadge, useTariffBadges } from '../tariffs.jsx'
import { LEAD_PLANS, leadPlanTitle } from '../../shared/lead-fields.js'

const LOST = 'Проиграно'

const LOST_REASONS = ['Дорого', 'Выбрали другого', 'Отложили', 'Не отвечает', 'Не наша задача']

/**
 * Подтверждение отказа. Нужно по двум причинам: карточку легко утащить в «Проиграно»
 * случайно, и причина отказа — самое ценное, что остаётся от несостоявшейся сделки.
 */
function LostDialog({ deal, onCancel, onConfirm }) {
  const [reason, setReason] = useState('')
  // Клиент сам сказал «не актуально» или «не звоните» — серия уточнений не нужна (задание сайта 2026-12-15).
  const [noContact, setNoContact] = useState(false)
  // Можно ли уточнять вообще (ADR-038): клиент мог уже просить не связываться, а согласия с заявки может не быть.
  // null — ещё не знаем; при ошибке считаем, что можно, — сервер всё равно проверит сам.
  const [check, setCheck] = useState(null)
  useEffect(() => {
    let alive = true
    api(`/crm/deals/${deal.id}/winback-check`).then((r) => alive && setCheck(r), () => alive && setCheck({ allowed: true }))
    return () => { alive = false }
  }, [deal.id])
  const blocked = check && !check.allowed
  return (
    <Modal title="Отметить как проигранную" onClose={onCancel}>
      <div className="crm-form">
        {blocked ? (
          <p className="lost-lead">
            Сделка «{deal.title}» уйдёт в «Проиграно». Напоминаний уточнить у клиента не будет: {check.text}.
          </p>
        ) : (
          <p className="lost-lead">
            Сделка «{deal.title}» уйдёт в «Проиграно». CRM поставит три напоминания уточнить у клиента,
            актуальна ли задача, — через неделю, месяц и два. Это только уточнение, не предложение услуг.
            <span className="crm-cap lost-hint">{WINBACK_CHANNEL_HINT}</span>
          </p>
        )}
        <label>
          Причина отказа
          <input
            autoFocus
            value={reason}
            maxLength={500}
            placeholder="Своими словами или выберите ниже"
            onChange={(e) => setReason(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && onConfirm(reason, noContact)}
          />
        </label>
        <div className="lost-reasons">
          {LOST_REASONS.map((r) => (
            <button key={r} type="button" className={reason === r ? 'on' : ''} onClick={() => setReason(r)}>
              {r}
            </button>
          ))}
        </div>
        {check?.reason !== 'no_contact' && (
          <label className="tariff-check">
            <input type="checkbox" checked={noContact} onChange={(e) => setNoContact(e.target.checked)} />
            Клиент сказал, что задача не актуальна, или просил не связываться
          </label>
        )}
        {noContact && (
          <div className="crm-cap">
            Напоминаний не будет ни по этой, ни по другим сделкам клиента: в карточке появится отметка «просил не связываться».
            Её снимет новая заявка клиента или сотрудник по его просьбе.
          </div>
        )}
        <div className="crm-form-actions">
          <button type="button" className="btn" onClick={onCancel}>Отмена</button>
          <button type="button" className="btn primary" onClick={() => onConfirm(reason, noContact)}>Отметить проигранной</button>
        </div>
      </div>
    </Modal>
  )
}

export default function Deals() {
  const [deals, setDeals] = useState(null)
  const [contacts, setContacts] = useState([])
  const [modal, setModal] = useState(null) // {initial}
  const [menuFor, setMenuFor] = useState(null)
  const [lostFor, setLostFor] = useState(null) // {deal, stage} — диалог причины отказа
  const dragId = useRef(null)
  const [project, setProject] = useProjectFilter()
  const [planFilter, setPlanFilter] = useState('') // '' — все; 'none' — без тарифа; иначе код
  const tariffs = useTariffBadges()

  // Считаем запросы: при быстром переключении проекта ответы могут прийти не по
  // порядку, и медленный старый затёр бы свежий — на доске оказался бы чужой проект.
  const reqId = useRef(0)
  const load = useCallback(() => {
    const id = ++reqId.current
    // контакты — для подписи «чей это лид», их берём по тому же фильтру
    Promise.all([repo.list('deals', { project }), repo.list('contacts', { project })])
      .then(([d, c]) => {
        if (id !== reqId.current) return
        setDeals(d.items)
        setContacts(c.items)
      })
      .catch((e) => id === reqId.current && apiErrorToast(e))
  }, [project])
  useEffect(load, [load])
  useEffect(() => onRefresh(load), [load])

  useEffect(() => {
    const close = () => setMenuFor(null)
    window.addEventListener('click', close)
    return () => window.removeEventListener('click', close)
  }, [])

  const contactById = useMemo(() => new Map(contacts.map((c) => [c.id, c.name])), [contacts])
  const contactName = (id) => contactById.get(id) || '—'

  const move = async (deal, stage, lostReason, noContact = false) => {
    setMenuFor(null)
    if (deal.stage === stage) return
    // «Проиграно» запускает двухмесячную воронку возврата, поэтому спрашиваем причину —
    // заодно это защита от случайного перетаскивания карточки на канбане.
    if (stage === LOST && lostReason === undefined) {
      setLostFor({ deal, stage })
      return
    }
    const prev = deals
    setDeals((ds) => ds.map((d) => (d.id === deal.id ? { ...d, stage } : d)))
    try {
      const res = await repo.update('deals', deal.id, { stage, lostReason, ...(noContact ? { noContact: true } : {}), expectedUpdatedAt: deal.updated_at })
      if (res?.winback?.started) toast(`Запланировано ${res.winback.tasks} напоминания уточнить, актуальна ли задача`)
      if (res?.winback?.skipped) {
        const why = { no_contact: 'клиент просил не связываться', no_consent: 'согласия на обработку нет — уточнять нельзя' }[res.winback.reason]
        toast(`Сделка проиграна — напоминаний не будет${why ? `: ${why}` : ''}`)
      }
      if (res?.winback?.cancelled) toast('Сделка в работе — напоминания о возврате сняты')
      load()
    } catch (err) {
      setDeals(prev)
      if (err.kind === 'conflict') {
        toast('Сделка изменена в другом окне — обновляю', 'error')
        load()
      } else apiErrorToast(err)
    }
  }

  const remove = async (deal) => {
    setMenuFor(null)
    if (!window.confirm(`Удалить сделку «${deal.title}»? Текст заявки, тариф, контакт для счёта и фото удалятся безвозвратно, удаление попадёт в акт об уничтожении. Карточка клиента и действия по ней сохранятся.`)) return
    try {
      await repo.remove('deals', deal.id)
      toast('Сделка удалена')
      load()
    } catch (err) {
      apiErrorToast(err)
    }
  }

  if (!deals)
    return (
      <>
        <h1 className="crm-h1">Сделки</h1>
        <div className="kanban">{STAGES.slice(0, 4).map((s) => <div className="kanban-col" key={s}><div className="skeleton" /><div className="skeleton" style={{ height: 60 }} /></div>)}</div>
      </>
    )

  // Фильтр по тарифу из заявки (задание сайта 2026-10-16) — на клиенте: список сделок уже здесь.
  const shown = planFilter ? deals.filter((d) => (planFilter === 'none' ? !d.plan : d.plan === planFilter)) : deals

  return (
    <>
      <div className="crm-head">
        <div>
          <h1 className="crm-h1">Сделки</h1>
          <div className="crm-sub">{shown.filter((d) => !TERMINAL.includes(d.stage)).length} в работе · {fmtMoney(shown.filter((d) => !TERMINAL.includes(d.stage)).reduce((s, d) => s + (d.amount || 0), 0))}</div>
        </div>
        <div className="crm-head-actions">
          <select className="crm-select" value={planFilter} onChange={(e) => setPlanFilter(e.target.value)} aria-label="Фильтр по тарифу">
            <option value="">Все тарифы</option>
            {LEAD_PLANS.map((p) => <option key={p} value={p}>{leadPlanTitle(p)}</option>)}
            <option value="none">Без тарифа</option>
          </select>
          <ProjectFilter value={project} onChange={setProject} />
          <button className="btn primary" onClick={() => setModal({ initial: {} })}>+ Сделка</button>
        </div>
      </div>
      <div className="kanban">
        {STAGES.map((stage) => {
          const col = shown.filter((d) => d.stage === stage)
          const sum = col.reduce((s, d) => s + (d.amount || 0), 0)
          return (
            <div
              className={`kanban-col${TERMINAL.includes(stage) ? ' terminal' : ''}`}
              key={stage}
              onDragOver={(e) => e.preventDefault()}
              onDrop={() => {
                const deal = deals.find((d) => d.id === dragId.current)
                if (deal) move(deal, stage)
              }}
            >
              <h3>{stage}<span>{sum > 0 ? fmtMoney(sum) : col.length || ''}</span></h3>
              {col.length === 0 && <div className="kanban-empty">Перетащите сделку сюда или создайте новую</div>}
              {col.map((deal) => (
                <div
                  className="deal-card"
                  key={deal.id}
                  draggable
                  onDragStart={() => (dragId.current = deal.id)}
                  onDoubleClick={() => setModal({ initial: deal })}
                >
                  <div className="deal-title">{deal.title}</div>
                  <div className="deal-meta">
                    <Link to={`/crm/contacts/${deal.contact_id}`}>{contactName(deal.contact_id)}</Link>
                    <span className="deal-amount">{fmtMoney(deal.amount)}</span>
                  </div>
                  <ProjectBadge id={deal.project_id} when={project === 'all'} />
                  {deal.plan && <div className="deal-plan">Тариф: {leadPlanTitle(deal.plan)}</div>}
                  {tariffs[deal.contact_id] && <div style={{ marginTop: 6 }}><TariffBadge badge={tariffs[deal.contact_id]} /></div>}
                  <button
                    className="deal-move"
                    aria-label="Переместить или изменить"
                    onClick={(e) => {
                      e.stopPropagation()
                      setMenuFor(menuFor === deal.id ? null : deal.id)
                    }}
                  >⋯</button>
                  {menuFor === deal.id && (
                    <div className="menu" onClick={(e) => e.stopPropagation()}>
                      {STAGES.filter((s) => s !== deal.stage).map((s) => (
                        <button key={s} onClick={() => move(deal, s)}>→ {s}</button>
                      ))}
                      <button onClick={() => { setMenuFor(null); setModal({ initial: deal }) }}>Изменить</button>
                      <button className="danger" onClick={() => remove(deal)}>Удалить</button>
                    </div>
                  )}
                </div>
              ))}
            </div>
          )
        })}
      </div>
      {lostFor && (
        <LostDialog
          deal={lostFor.deal}
          onCancel={() => setLostFor(null)}
          onConfirm={(reason, noContact) => {
            const { deal, stage } = lostFor
            setLostFor(null)
            move(deal, stage, reason, noContact)
          }}
        />
      )}
      {modal && <EntityModal entity="deals" initial={modal.initial} onSaved={load} onClose={() => setModal(null)} />}
    </>
  )
}
