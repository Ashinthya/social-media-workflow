// Decides whether a WhatsApp caption is a real post, and when it should go out.

const TAG = /^#post(?![\p{L}\p{N}_])/iu
const INVISIBLE = /^[\s\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]+/u

const LIMITS = { instagram: 2200, linkedin: 3000 }

const clean = text => (text ?? '').replace(INVISIBLE, '').trim()

export const hasPostTag = text => TAG.test(clean(text))

/**
 * Reads "#post caption", "#post 8pm caption" or "#post tomorrow 9:30am caption".
 * Returns null when the text is not a post.
 */
export function parsePost(text, now = new Date()) {
  const input = clean(text)
  if (!TAG.test(input)) return null

  const rest = clean(input.replace(TAG, '').replace(/^\s*[:\-–—]+(?=\s)/, ''))
  const schedule = readTime(rest, now)
  if (!schedule) return { caption: rest, publishAt: null }

  const caption = clean(rest.slice(schedule.length).replace(/^\s*[:\-–—|]+(?=\s)/, ''))
  return { caption, publishAt: schedule.date }
}

// A time counts only right after #post, and only when it is unmistakable:
// "8pm", "8:30 pm" or "20:30". "#post 5 tips" and "#post 8 March" stay plain captions.
function readTime(text, now) {
  const m = /^(?:(today|tomorrow)\s+)?(?:at\s+)?(\d{1,2})(?:[:.](\d{2}))?\s*([ap])\.?m\b\.?/iu.exec(text)
    ?? /^(?:(today|tomorrow)\s+)?(?:at\s+)?(\d{1,2}):(\d{2})(?![\d:])/iu.exec(text)
  if (!m) return null

  // "#post 8pm - 10pm Workshop" describes the event, it is not a schedule.
  if (/^\s*(?:-|–|—|to\b|till\b|until\b)\s*\d/iu.test(text.slice(m[0].length))) return null

  let hour = Number(m[2])
  const minute = Number(m[3] ?? 0)
  const half = m[4]?.toLowerCase()
  if (minute > 59) return null
  if (half) {
    if (hour < 1 || hour > 12) return null
    hour = (hour % 12) + (half === 'p' ? 12 : 0)
  } else if (hour > 23) return null

  const date = new Date(now)
  date.setHours(hour, minute, 0, 0)
  const day = m[1]?.toLowerCase()
  if (day === 'tomorrow') date.setDate(date.getDate() + 1)
  else if (date <= now) {
    if (day === 'today') return null
    date.setDate(date.getDate() + 1)
  }
  return { date, length: m[0].length }
}

/** WhatsApp's *bold*, _italic_ and ~strike~ marks look like typos on other platforms. */
export function stripWhatsAppFormatting(text) {
  let out = text.replace(/```([\s\S]+?)```/g, '$1')
  for (const mark of ['*', '_', '~']) {
    const m = mark === '*' ? '\\*' : mark
    const pair = new RegExp(`(^|[\\s([{"'*_~])${m}(\\S(?:[^\\n${m}]*?\\S)?)${m}(?=$|[\\s.,!?:;)\\]}"'*_~])`, 'gmu')
    out = out.replace(pair, '$1$2')
  }
  return out
}

export function captionFor(target, caption) {
  if (target === 'channel') return caption
  const text = stripWhatsAppFormatting(caption)
  const limit = LIMITS[target]
  if (!limit || text.length <= limit) return text
  const cut = text.slice(0, limit - 1)
  const space = cut.lastIndexOf(' ')
  const end = space > limit * 0.8 ? space : cut.length
  return cut.slice(0, end).replace(/[\uD800-\uDBFF]$/, '').trimEnd() + '…'
}
