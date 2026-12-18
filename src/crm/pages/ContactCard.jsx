import { useCallback, useEffect, useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router-dom'
import { api, repo } from '../api.js'
import { WINBACK_CHANNEL_HINT } from '../winback.js'
import { EntityModal } from '../forms.jsx'
import { apiErrorToast, fmtMoney, onRefresh, relTime, toast } from '../ui.jsx'
import { TariffBlock } from '../tariffs.jsx'
import { MergeModal } from '../merge.jsx'
import { UploadsBlock } from '../uploads.jsx'
import { invoiceLabel, leadPlanTitle } from '../../shared/lead-fields.js'
import { channelTitle } from '../../shared/attribution.js'
import { formatBytes } from './AccountSettings.jsx'

export default function ContactCard({ user }) {
  const { id } = useParams()
  const navigate = useNavigate()
  const [card, setCard] = useState(null)
  const [missing, setMissing] = useState(false)
  const [modal, setModal] = useState(null) // {entity, initial}
  const [tab, setTab] = useState('all')
  const [photos, setPhotos] = useState([])
  const [mergeOpen, setMergeOpen] = useState(false)
  const [dupCount, setDupCount] = useState(0)
  const isAdmin = user?.role === 'admin'

  const load = useCallback(() => {
    repo.contactCard(id).then(setCard).catch((err) => {
      if (err.status === 404) setMissing(true)
      else apiErrorToast(err)
    })
    // Фото из заявок (ADR-022): список без ссылок на файлы — открывается только по кнопке, под входом.
    api(`/crm/contacts/${id}/photos`).then((r) => setPhotos(r.items)).catch(() => setPhotos([]))
    // Возможные дубли (слияние — только администратор): считаем, чтобы подсказать прямо на карточке.
    if (isAdmin) api(`/crm/contacts/${id}/duplicates`).then((r) => setDupCount(r.items.length)).catch(() => setDupCount(0))
    else setDupCount(0)
  }, [id, isAdmin])
  useEffect(load, [load])
  useEffect(() => onRefresh(load), [load])

  if (missing)
    return <div className="empty">Контакт не найден. <Link to="/crm/contacts" className="btn">К списку</Link></div>
  if (!card)
    return <><div className="skeleton" style={{ width: 220, height: 24 }} /><div className="tile"><div className="skeleton" /><div className="skeleton" /></div></>

  const { contact, deals, tasks, interactions } = card
  // Открыты задачи серии «вернуть клиента» — новое действие по умолчанию отмечено как её касание (ADR-036).
  const winbackOpen = tasks.some((t) => !t.done && t.winback_sequence_id)

  const declineWinback = async (t) => {
    if (!window.confirm('Клиент сказал, что задача не актуальна, или просил не связываться?\n\nЭта задача закроется, остальные напоминания по всем сделкам клиента будут сняты, в карточке появится отметка «просил не связываться» — новых напоминаний не будет, пока клиент сам не оставит заявку или сотрудник не снимет отметку по его просьбе.')) return
    try {
      const res = await repo.winbackDecline(t.id)
      toast(res?.removed ? `Серия остановлена, отметка «не связываться» поставлена — снято напоминаний: ${res.removed}` : 'Серия остановлена, отметка «не связываться» поставлена')
      load()
    } catch (err) { apiErrorToast(err) }
  }

  const archive = async () => {
    try {
      await repo.update('contacts', contact.id, { archived: contact.archived ? 0 : 1 })
      toast(contact.archived ? 'Возвращён из архива' : 'Контакт в архиве')
      load()
    } catch (err) { apiErrorToast(err) }
  }

  const removeDeal = async (deal) => {
    if (!window.confirm(`Удалить сделку «${deal.title}»? Текст заявки, тариф, контакт для счёта и фото удалятся безвозвратно, удаление попадёт в акт об уничтожении. Карточка клиента и действия по ней сохранятся.`)) return
    try {
      await repo.remove('deals', deal.id)
      toast('Сделка удалена')
      load()
    } catch (err) { apiErrorToast(err) }
  }

  const remove = async () => {
    if (!window.confirm(`Удалить контакт «${contact.name}» вместе с задачами и историей?\n\nНа удаление составится акт об уничтожении данных (суточный) — его нужно подписать в «Права ПДн» → «Акты».`)) return
    try {
      await repo.remove('contacts', contact.id)
      toast('Контакт удалён')
      navigate('/crm/contacts')
    } catch (err) {
      if (err.kind === 'conflict' || err.data?.error === 'has_deals') toast('У контакта есть сделки — используйте архив', 'error')
      else apiErrorToast(err)
    }
  }

  // Удаление по требованию клиента (152-ФЗ, ADR-035; раньше было обезличивание). Необратимо, поэтому
  // подтверждение прямо перечисляет, что исчезнет, а что останется — владелец не программист. Сервер сам заводит
  // исполненный запрос субъекта и акт об уничтожении (ADR-036) — здесь спрашиваем только то, что нужно для них.
  const erase = async () => {
    const kind = window.confirm(
      'Клиент отозвал согласие на обработку данных?\n\n'
      + 'ОК — да, отозвал согласие.\nОтмена — нет, просто просит удалить данные.'
    ) ? 'stop' : 'delete'
    const fromCard = [contact.phone, contact.email, contact.messenger].filter(Boolean).join(', ')
    const requester = window.prompt(
      'Как клиент обратился с требованием? Укажите телефон, почту или ник, с которого пришло обращение.\n'
      + 'Это попадёт в запрос и акт об уничтожении — по нему видно, чьи данные удалены.',
      fromCard,
    )
    if (requester === null) return
    if (!window.confirm(
      `Удалить все данные клиента «${contact.name}» по его требованию?\n\n`
      + 'Будут удалены: карточка, сделки, действия и переписка, задачи, согласия, фото и файлы, тарифы и ссылки в кабинет.\n'
      + 'Останутся: число сделок в итогах главной (проект, квартал, стадия — без имени, номеров и сумм), запрос с контактом '
      + 'заявителя, акт об уничтожении (его нужно подписать: «Права ПДн» → «Акты») и запись в журнале без номера карточки.\n\n'
      + 'Отменить это будет НЕЛЬЗЯ.'
    )) return
    try {
      const res = await api(`/crm/contacts/${contact.id}/erase`, { method: 'POST', body: { kind, requester: requester.trim() } })
      toast(res?.actId ? `Данные клиента удалены. Составлен акт № ${res.actId} — подпишите его в «Права ПДн»` : 'Данные клиента удалены')
      navigate('/crm/contacts')
    } catch (err) {
      if (err.data?.error === 'admin_only') toast('Удалять по требованию может только администратор', 'error')
      else apiErrorToast(err)
    }
  }

  const timeline = [
    ...interactions.map((i) => ({ kind: 'interaction', at: i.happened_at, item: i })),
    ...tasks.map((t) => ({ kind: 'task', at: t.due_date || t.created_at, item: t })),
  ].sort((a, b) => (b.at || '').localeCompare(a.at || ''))
  const shown = timeline.filter((e) => tab === 'all' || (tab === 'calls' && e.kind === 'interaction') || (tab === 'tasks' && e.kind === 'task'))

  return (
    <>
      <div className="crm-head">
        <div>
          <h1 className="crm-h1">{contact.name}</h1>
          <div className="crm-sub">
            {[contact.company, contact.phone, contact.email, contact.messenger].filter(Boolean).join(' · ') || 'нет данных'}
            {contact.suspicious ? ' · ⚠ подозрительный' : ''}{contact.archived ? ' · в архиве' : ''}
            {contact.anonymized_at ? ' · 🔒 обезличен ранее — будет удалён ночной уборкой' : ''}
            {Number(contact.email_opt_out) ? ' · ✉ не писать на почту' : ''}
            {Number(contact.no_contact) ? ' · 🚫 просил не связываться' : ''}
          </div>
        </div>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <button className="btn" onClick={() => setModal({ entity: 'contacts', initial: contact })}>Изменить</button>
          <button className="btn" onClick={() => setModal({ entity: 'interactions', initial: { contact_id: contact.id, winback: winbackOpen ? 1 : 0 } })}>+ Действие</button>
          <button className="btn" onClick={() => setModal({ entity: 'tasks', initial: { contact_id: contact.id } })}>+ Задача</button>
          <button className="btn" onClick={() => setModal({ entity: 'deals', initial: { contact_id: contact.id } })}>+ Сделка</button>
          <button className="btn" onClick={archive}>{contact.archived ? 'Из архива' : 'В архив'}</button>
          {isAdmin && !contact.anonymized_at && (
            <button className="btn" onClick={() => setMergeOpen(true)} title="Присоединить к этой карточке дубль того же человека">
              Объединить…{dupCount > 0 ? ` (${dupCount})` : ''}
            </button>
          )}
          {isAdmin && (
            <button className="btn danger" onClick={erase} title="Исполнить требование клиента об удалении данных (152-ФЗ): карточка и сделки удаляются, в итогах остаётся только число сделок; составляется акт">
              Удалить по требованию
            </button>
          )}
          {deals.length === 0 && <button className="btn danger" onClick={remove}>Удалить</button>}
        </div>
      </div>

      <div className="crm-grid">
        <section className="tile" aria-label="Сделки контакта">
          <div className="tile-title"><span className="tile-num">01</span><h2>Сделки</h2></div>
          {deals.length === 0 && <div className="empty">Сделок нет.</div>}
          {deals.map((d) => (
            <div className="row-line" key={d.id}>
              <div>
                <div className="row-name">{d.title}</div>
                <div className="row-meta">{d.stage}{d.note ? ` · ${d.note.slice(0, 80)}` : ''}</div>
                {(d.plan || d.invoice_channel) && (
                  <div className="row-meta">
                    {d.plan ? `Тариф: ${leadPlanTitle(d.plan)}` : ''}
                    {d.plan && d.invoice_channel ? ' · ' : ''}
                    {d.invoice_channel ? `Счёт: ${invoiceLabel(d.invoice_channel, d.invoice_contact)}` : ''}
                  </div>
                )}
                {d.channel && (
                  <div className="row-meta">
                    Откуда пришёл: {channelTitle(d.channel)}
                    {d.ref_host && d.channel !== 'direct' ? ` (${d.ref_host})` : ''}
                    {d.utm_campaign ? ` · кампания «${d.utm_campaign}»` : ''}
                  </div>
                )}
              </div>
              <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <span className="deal-amount">{fmtMoney(d.amount)}</span>
                <button
                  className="btn danger"
                  style={{ minHeight: 28, padding: '2px 10px', fontSize: 12 }}
                  title="Удалить сделку"
                  onClick={() => removeDeal(d)}
                >✕</button>
              </span>
            </div>
          ))}
        </section>

        <section className="tile" aria-label="Заметка">
          <div className="tile-title"><span className="tile-num">02</span><h2>Заметка</h2></div>
          <p style={{ color: 'var(--text-2)', fontSize: 14 }}>{contact.note || '—'}</p>
          <div className="crm-cap">Источник: {contact.source} · создан {relTime(contact.created_at)}</div>
        </section>

        {photos.length > 0 && (
          <section className="tile" aria-label="Фото из заявок">
            <div className="tile-title"><span className="tile-num">▣</span><h2>Фото из заявок</h2></div>
            {photos.map((p) => (
              <div className="row-line" key={p.id}>
                <div>
                  <div className="row-name">{p.original_name || `Фото ${p.idx + 1}`}</div>
                  <div className="row-meta">{formatBytes(p.size)} · {relTime(p.created_at)}</div>
                </div>
                {/* Файл отдаёт сервер только вошедшему сотруднику, как вложение; открытие пишется в журнал. */}
                <a className="btn" href={`/api/crm/photos/${p.id}`} download>Скачать</a>
              </div>
            ))}
            <div className="crm-cap">Исходные файлы без сжатия, в них могут быть координаты съёмки — это данные клиента, не пересылайте их в мессенджеры.</div>
          </section>
        )}

        <UploadsBlock contactId={contact.id} anonymized={Boolean(contact.anonymized_at)} />

        {isAdmin && dupCount > 0 && !contact.anonymized_at && (
          <section className="tile" aria-label="Возможные дубли">
            <div className="tile-title"><span className="tile-num">⚠</span><h2>Возможные дубли</h2></div>
            <p style={{ color: 'var(--text-2)', fontSize: 14 }}>
              Найдено карточек с тем же телефоном, почтой или ником: {dupCount}. Если это один человек — объедините карточки, чтобы история и сделки были в одном месте.
            </p>
            <button className="btn" onClick={() => setMergeOpen(true)}>Посмотреть и объединить</button>
          </section>
        )}

        {!contact.anonymized_at && <TariffBlock contactId={contact.id} />}

        <section className="tile span2" aria-label="История">
          <div className="tile-title">
            <span className="tile-num">03</span><h2>История</h2>
            <div style={{ marginLeft: 'auto', display: 'flex', gap: 6 }}>
              {[['all', 'Всё'], ['calls', 'Действия'], ['tasks', 'Задачи']].map(([key, label]) => (
                <button key={key} className={`btn${tab === key ? ' primary' : ''}`} style={{ minHeight: 32, padding: '4px 12px', fontSize: 12.5 }} onClick={() => setTab(key)}>{label}</button>
              ))}
            </div>
          </div>
          {shown.length === 0 && <div className="empty">Пока пусто — залогируйте звонок или создайте задачу.</div>}
          {shown.map((e) => (
            <div className="act-line" key={`${e.kind}-${e.item.id}`}>
              <span className="act-dot" style={e.kind === 'task' ? { background: 'var(--accent-3)', boxShadow: '0 0 8px var(--accent-3)' } : undefined} />
              {/* pre-wrap обязателен: транскрипты чата и записи о повторных заявках
                  многострочные, без него весь диалог схлопывается в одну строку.
                  break-word — на случай длинных ссылок в переписке. */}
              <div style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
                {e.kind === 'interaction'
                  ? `${e.item.type[0].toUpperCase()}${e.item.type.slice(1)}${Number(e.item.winback) ? ' (серия «вернуть клиента»)' : ''}${e.item.note ? ` — ${e.item.note}` : ''}`
                  : `Задача: ${e.item.title}${e.item.done ? ' ✓' : ''}`}
                <span className="act-time">{relTime(e.at)}</span>
                {e.kind === 'task' && !e.item.done && e.item.winback_sequence_id ? (
                  <div>
                    <span className="task-hint">{WINBACK_CHANNEL_HINT}</span>
                    <button className="btn task-decline" onClick={() => declineWinback(e.item)}>Не актуально / просил не связываться</button>
                  </div>
                ) : null}
              </div>
            </div>
          ))}
        </section>
      </div>
      {modal && <EntityModal entity={modal.entity} initial={modal.initial} onSaved={load} onClose={() => setModal(null)} />}
      {mergeOpen && <MergeModal contact={contact} onClose={() => setMergeOpen(false)} onDone={() => { setMergeOpen(false); load() }} />}
    </>
  )
}
