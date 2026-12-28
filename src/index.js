import { spawn } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import pino from 'pino'
import { createBuffer } from './buffer.js'
import { openDb } from './db.js'
import { createPublisher } from './publisher.js'
import { createWeb } from './web.js'
import { createWhatsApp } from './whatsapp.js'

const DATA = fileURLToPath(new URL('../data/', import.meta.url))
const PORT = Number(process.env.PORT) || 3000
const address = `http://localhost:${PORT}`
const logger = pino({ level: 'info', base: undefined }, pino.destination({ dest: join(DATA, 'app.log'), mkdir: true, sync: true }))

mkdirSync(DATA, { recursive: true })
const db = openDb(join(DATA, 'app.db'))

let publisher
const whatsapp = createWhatsApp({
  sessionPath: join(DATA, 'whatsapp-session.db'),
  logger: logger.child({ part: 'whatsapp' }, { level: 'warn' }),
  onMessage: m => publisher.onMessage(m),
})
const buffer = createBuffer({ getKey: () => db.getSetting('bufferKey') })
publisher = createPublisher({ db, whatsapp, buffer, mediaDir: join(DATA, 'flyers'), logger })
const { server, refreshAccounts } = createWeb({ db, whatsapp, buffer, publisher, logger })

function openBrowser() {
  if (!process.argv.includes('--open') || process.platform !== 'win32') return
  spawn('explorer.exe', [address], { detached: true, stdio: 'ignore' }).unref()
}

server.once('error', err => {
  if (err.code === 'EADDRINUSE') {
    console.log(`Post Once is already running: ${address}`)
    openBrowser()
  } else {
    console.error('Could not start the page:', err.message)
  }
  process.exit(err.code === 'EADDRINUSE' ? 0 : 1)
})

// The page starts first, so a second copy stops here and never touches the WhatsApp session.
server.listen(PORT, '127.0.0.1', async () => {
  console.log(`Post Once is running: ${address}\nKeep this window open. Press Ctrl+C to stop.`)
  openBrowser()
  refreshAccounts()
  setInterval(refreshAccounts, 2 * 3_600_000)
  try {
    await whatsapp.start()
  } catch (err) {
    logger.error({ err: err?.stack }, 'WhatsApp could not start')
    console.error('WhatsApp could not start:', err.message)
  }
  publisher.start()
})

let closing = false
async function stop() {
  if (closing) return
  closing = true
  setTimeout(() => process.exit(0), 5000).unref()
  await whatsapp.stop().catch(() => {})
  db.close()
  process.exit(0)
}
process.on('SIGINT', stop)
process.on('SIGTERM', stop)
process.on('SIGHUP', stop)
process.on('unhandledRejection', err => logger.error({ err: err?.stack ?? String(err) }, 'Unhandled error'))
