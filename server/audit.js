// Номер карточки в журнале действий (ADR-034, дополнение задания сайта Визора 2026-12-11).
//
// Пока у оператора есть связь «номер карточки → человек» (резервные копии, рабочие файлы, документы об оплате), запись
// «контакт #N» в журнале — персональные данные без срока хранения. Политика обещает: когда мы удаляем данные человека,
// номер карточки в журнале тоже стирается. Поэтому удаление и обезличивание контакта (и только они) проходят по его
// записям журнала и стирают в них: contact_id, entity_id (номер карточки или связанной записи — сделки, ссылки, тарифа,
// фото, отчёта) и номера в тексте detail. Что произошло и когда — action, entity, created_at, кто — остаётся.
//
// Записи находим по audit_log.contact_id (его заполняет audit() с этой правки) и, для записей до неё, по самой карточке
// (entity 'contacts'), по тексту «контакт #N» / «карточка #N» и по связанным записям, которые ещё помнят контакт.
// Записи о запросах субъекта ПДн (entity 'pd_requests') сюда НЕ входят: это подтверждение исполнения запроса, номер
// запроса — не номер карточки, а сам запрос хранится отдельно (pd_requests).
//
// Заводишь новую запись журнала о клиенте — передай в audit() седьмым аргументом номер его карточки. Новый идентификатор
// в тексте detail (кроме «#число», маски почты и номера отчёта) — допиши его в scrubAuditDetail, иначе он переживёт удаление.

/** Связанные таблицы, у записей журнала которых до этой правки не было contact_id: ищем по их id, пока они помнят контакт. */
const LEGACY_RELATED = ['deals', 'tasks', 'interactions', 'entitlements', 'client_links', 'client_identities', 'lead_photos', 'upload_requests', 'upload_files', 'reports', 'client_emails']

/** Текст записи без номеров: «#число» (карточка, слитая карточка, тарифы), маска почты из письма клиенту, номер отчёта NVizor. */
export function scrubAuditDetail(detail) {
  return String(detail ?? '')
    .replace(/#\d+/g, '#—')
    .replace(/[^\s,;:()«»]*\*\*\*@[^\s,;:()«»]+/g, '***')
    .replace(/(отчёт) .+?(?= \(| опубликован|: новая версия|$)/g, '$1 —')
}

/** id записей журнала, относящихся к карточке contactId (новые — по contact_id, прежние — по карточке, тексту и связанным записям). */
export async function contactAuditIds(q, contactId) {
  const id = Number(contactId)
  if (!Number.isInteger(id)) return []
  const ids = new Set((await q.prepare('SELECT id FROM audit_log WHERE contact_id = ?').all(id)).map((r) => r.id))
  // LIKE находит «#12» и в «#123» — точную границу числа проверяем здесь, а не регулярным выражением в SQL (pg-mem его не знает).
  const mention = new RegExp(`(?:контакт|карточка) #${id}(?!\\d)`)
  const legacy = await q.prepare(
    `SELECT id, entity, entity_id, detail FROM audit_log WHERE contact_id IS NULL AND entity <> 'pd_requests'
       AND ((entity = 'contacts' AND entity_id = ?) OR detail LIKE ? OR detail LIKE ?)`
  ).all(id, `%контакт #${id}%`, `%карточка #${id}%`)
  for (const r of legacy) if ((r.entity === 'contacts' && Number(r.entity_id) === id) || mention.test(r.detail || '')) ids.add(r.id)
  for (const table of LEGACY_RELATED) {
    const rows = await q.prepare(`SELECT id FROM audit_log WHERE contact_id IS NULL AND entity = ? AND entity_id IN (SELECT id FROM ${table} WHERE contact_id = ?)`).all(table, id)
    for (const r of rows) ids.add(r.id)
  }
  return [...ids]
}

/**
 * Стирает номер карточки в записях журнала контакта. Вызывать ВНУТРИ транзакции удаления или обезличивания и ДО того, как
 * связанные записи (задачи, ссылки, тарифы, фото) удалены: по ним находятся записи журнала, написанные до этой правки.
 * @returns число исправленных записей
 */
export async function scrubContactAudit(q, contactId) {
  const ids = await contactAuditIds(q, contactId)
  for (const auditId of ids) {
    const row = await q.prepare('SELECT detail FROM audit_log WHERE id = ?').get(auditId)
    await q.prepare('UPDATE audit_log SET contact_id = NULL, entity_id = NULL, detail = ? WHERE id = ?').run(scrubAuditDetail(row?.detail), auditId)
  }
  return ids.length
}

/** Слияние карточек: записи журнала слитой карточки переходят к оставшейся — иначе её удаление их бы не нашло. */
export async function moveContactAudit(q, fromId, toId) {
  const ids = await contactAuditIds(q, fromId)
  for (const auditId of ids) await q.prepare('UPDATE audit_log SET contact_id = ? WHERE id = ?').run(toId, auditId)
  return ids.length
}
