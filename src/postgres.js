import { readFileSync } from 'node:fs'
import pg from 'pg'

const BIGINT = 20
const LOST_CONNECTION = /^(ECONN|ETIMEDOUT|EPIPE|ENOTFOUND|EAI_AGAIN|08|57P0)/

/** Encrypted, and checked against the right certificate, for every server except one on this computer. */
function security(host) {
  if (['localhost', '127.0.0.1', '::1', '[::1]'].includes(host)) return false
  if (/\.supabase\.(com|co)$/.test(host)) {
    return { ca: readFileSync(new URL('../certs/supabase-ca.crt', import.meta.url), 'utf8') }
  }
  return true
}

export function connectPostgres(url) {
  let address
  try {
    address = new URL(url)
  } catch {
    throw new Error('DATABASE_URL is not a valid address. Special characters in the password must be written as codes, so a password with only letters and numbers is easiest.')
  }
  if (/\[YOUR-.*PASSWORD\]/i.test(decodeURIComponent(address.password))) {
    throw new Error('DATABASE_URL still contains the [YOUR-PASSWORD] placeholder. Replace it with your database password.')
  }
  address.search = '' // our own security settings apply, not the ones in the address

  const pool = new pg.Pool({
    connectionString: address.href,
    ssl: security(address.hostname),
    max: 4,
    connectionTimeoutMillis: 15_000,
    query_timeout: 30_000,
    keepAlive: true,
    types: { getTypeParser: (oid, format) => (oid === BIGINT ? Number : pg.types.getTypeParser(oid, format)) },
  })
  pool.on('error', () => {}) // an idle connection dropped; the next query opens a new one

  // Every statement in this app can safely run twice, so a dropped connection is simply tried again.
  async function steady(work) {
    for (let attempt = 1; ; attempt++) {
      try {
        return await work()
      } catch (err) {
        const lost = LOST_CONNECTION.test(err.code ?? '') || /terminated|timeout/i.test(err.message)
        if (!lost || attempt === 4) throw err
        await new Promise(resolve => setTimeout(resolve, attempt * 1000))
      }
    }
  }

  return {
    run: (sql, params) => steady(async () => (await pool.query(sql, params)).rows),
    batch: steps => steady(async () => {
      const client = await pool.connect()
      let broken
      try {
        await client.query('BEGIN')
        const rows = []
        for (const [sql, params] of steps) rows.push((await client.query(sql, params)).rows)
        await client.query('COMMIT')
        return rows
      } catch (err) {
        broken = err
        await client.query('ROLLBACK').catch(() => {})
        throw err
      } finally {
        client.release(broken)
      }
    }),
    close: () => pool.end(),
  }
}
