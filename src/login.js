// Password protection, used only when the app runs on a server.

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'

export const MIN_PASSWORD = 12
const DAYS = 30
const COOKIE = 'post_once'

const same = (a, b) => {
  const hash = value => createHash('sha256').update(value).digest()
  return timingSafeEqual(hash(a), hash(b))
}

export function createLogin({ password, db, delay = 1000 }) {
  let queue = Promise.resolve()
  let waiting = 0

  // Tied to the password: changing it logs everyone out.
  const sign = expires => createHmac('sha256', db.getSetting('loginSecret')).update(`${expires}:${password}`).digest('hex')

  async function prepare() {
    if (!db.getSetting('loginSecret')) await db.setSetting('loginSecret', randomBytes(32).toString('hex'))
  }

  function isLoggedIn(req) {
    const value = new RegExp(`(?:^|;\\s*)${COOKIE}=(\\d+)\\.([0-9a-f]{64})(?:;|$)`).exec(req.headers.cookie ?? '')
    return Boolean(value && Number(value[1]) > Date.now() && db.getSetting('loginSecret') && same(value[2], sign(value[1])))
  }

  /** Tries one password at a time, with a pause after each wrong one, so guessing is hopeless. */
  async function attempt(value) {
    if (waiting >= 5) throw new Error('Too many attempts. Wait a few seconds and try again.')
    waiting++
    const result = queue.then(async () => {
      if (same(String(value ?? ''), password)) return true
      await new Promise(resolve => setTimeout(resolve, delay))
      return false
    })
    queue = result.finally(() => { waiting-- })
    if (!await result) throw new Error('Wrong password.')
    const expires = Date.now() + DAYS * 86_400_000
    return cookie(`${expires}.${sign(expires)}`, DAYS * 86_400)
  }

  const cookie = (value, seconds) => `${COOKIE}=${value}; Path=/; Max-Age=${seconds}; HttpOnly; Secure; SameSite=Strict`

  return { prepare, isLoggedIn, attempt, clearCookie: () => cookie('', 0) }
}
