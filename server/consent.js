// Слепок согласия (152-ФЗ ст. 9: оператор обязан доказать согласие) — общий разбор для заявки (`POST /api/leads`, поле `consent`)
// и для привязки входа через Яндекс ID / VK ID (`POST /api/client/auth/<p>/start`, задание сайта 2026-12-11).
// Формат от сайта: `{ version, text, accepted_at }`. Ничего не отвергаем молча: кривые поля — пустые строки, решение об отказе — у вызывающего.

// Потолок текста (ADR-015, раунд 25): обрезка видна — `textTruncated` уходит в `consents.text_truncated`.
export const CONSENT_TEXT_MAX = 20000

const cut = (v, max) => String(v ?? '').trim().slice(0, max)

/** → { version, text, textTruncated, acceptedAt } — строки, без исключений на любом вводе. */
export function normalizeConsent(raw) {
  const c = raw && typeof raw === 'object' ? raw : {}
  const text = typeof c.text === 'string' ? c.text.trim() : ''
  return {
    version: typeof c.version === 'string' ? cut(c.version, 200) : '',
    text: text.slice(0, CONSENT_TEXT_MAX),
    textTruncated: text.length > CONSENT_TEXT_MAX,
    acceptedAt: typeof c.accepted_at === 'string' ? cut(c.accepted_at, 64) : '',
  }
}
