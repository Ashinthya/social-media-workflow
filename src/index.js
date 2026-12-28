import { spawn } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import pino from 'pino'
import { createBuffer } from './buffer.js'
import { openDb } from './db.js'
import { createLogin, MIN_PASSWORD } from './login.js'
import { createPublisher } from './publisher.js'
import { createWeb } from './web.js'
import { createWhatsApp } from './whatsapp.js'

const { ADMIN_PASSWORD, DATABASE_URL, RENDER } = process.env
const PORT = Number(process.env.PORT) || 3000
const online = Boolean(ADMIN_PASSWORD || RENDER) // on a server, not on someone's laptop
const dataDir = fileURLToPath(new URL('../data/', import.meta.url))
const address = online ? process.env.RENDER_EXTERNAL_URL ?? `port ${PORT}` : `http://localhost:${PORT}`

function fail(message) {
  console.error(`\nCannot start: ${message}\n`)
  process.exit(1)
}
if (online && (ADMIN_PASSWORD ?? '').length < MIN_PASSWORD) {
  fail(`set ADMIN_PASSWORD to a password of at least ${MIN_PASSWORD} characters. It protects the setup page.`)
}
if (RENDER && !DATABASE_URL) {
  fail('set DATABASE_URL to the database address. Without it, everything is forgotten at each restart.')
}

mkdirSync(dataDir, { recursive: true })
const logger = pino({ level: 'info', base: undefined },
  online ? pino.destination(1) : pino.destination({ dest: join(dataDir, 'app.log'), sync: true }))

const db = await openDb({ url: DATABASE_URL, dataDir }).catch(err => fail(`the database did not open. ${err.message}`))
const login = online ? createLogin({ password: ADMIN_PASSWORD, db }) : undefined
await login?.prepare()

let active = false
let publisher
const whatsapp = createWhatsApp({
  openSession: db.openSession,
  logger: logger.child({ part: 'whatsapp' }, { level: 'warn' }),
  onMessage: m => publisher.onMessage(m),
})
const buffer = createBuffer({ getKey: () => db.getSetting('bufferKey') })
publisher = createPublisher({ db, whatsapp, buffer, logger })
const { server, refreshAccounts } = createWeb({ db, whatsapp, buffer, publisher, logger, login, isActive: () => active })

function openBrowser() {
  if (!process.argv.includes('--open') || process.platform !== 'win32') return
  spawn('explorer.exe', [address], { detached: true, stdio: 'ignore' }).unref()
}

server.once('error', err => {
  if (err.code !== 'EADDRINUSE') fail(err.message)
  console.log(`Post Once is already running: ${address}`)
  openBrowser()
  process.exit(0)
})

// The page starts first, so a second copy on a laptop stops here and never touches the WhatsApp login.
server.listen(PORT, online ? '0.0.0.0' : '127.0.0.1', async () => {
  console.log(`Post Once is running: ${address}`)
  if (!online) console.log('Keep this window open. Press Ctrl+C to stop.')
  openBrowser()
  try {
    await activate()
  } catch (err) {
    logger.error({ err: err?.stack }, 'Could not start')
    fail(err.message)
  }
})

/** Starts the real work once no other copy is doing it, for example the old one during an update. */
async function activate() {
  for (let first = true; !await db.acquireLease(); first = false) {
    if (first) console.log('Another copy is still running. Waiting for it to stop.')
    await new Promise(resolve => setTimeout(resolve, 3000))
  }
  if (closing) return db.releaseLease()
  setInterval(keepLease, 15_000)
  await db.loadSettings()
  await whatsapp.start()
  active = true
  publisher.start()
  refreshAccounts()
  setInterval(refreshAccounts, 2 * 3_600_000)
}

async function keepLease() {
  try {
    if (await db.acquireLease() || closing) return
    fail('another copy of the app took over.')
  } catch (err) {
    logger.warn({ err: err?.message }, 'The database did not answer')
  }
}

let closing = false
async function stop(limit) {
  if (closing) return
  closing = true
  setTimeout(() => process.exit(0), limit + 6000).unref()
  try {
    await publisher.settle(limit)
    await whatsapp.stop()
    await db.releaseLease()
    await db.close()
  } catch (err) {
    logger.warn({ err: err?.message }, 'Did not stop cleanly')
  }
  process.exit(0)
}
process.on('SIGTERM', () => stop(20_000)) // a server update allows 30 seconds
process.on('SIGINT', () => stop(1000))
process.on('SIGHUP', () => stop(1000))
process.on('unhandledRejection', err => logger.error({ err: err?.stack ?? String(err) }, 'Unhandled error'))
