// The setup and status page. On a laptop only that computer can open it, on a server it needs a password.

import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import QRCode from 'qrcode'
import { LABELS } from './db.js'

const PUBLIC = new URL('../public/', import.meta.url)
const FILES = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
  '/login': ['login.html', 'text/html; charset=utf-8'],
  '/login.js': ['login.js', 'text/javascript; charset=utf-8'],
}
const OPEN_FILES = ['/login', '/login.js', '/style.css'] // needed before logging in
const HEADERS = {
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
}
const SERVICES = ['facebook', 'instagram', 'linkedin']

export function createWeb({ db, whatsapp, buffer, publisher, logger, login, isActive = () => true }) {
  let accounts = { list: [], error: null }
  let qr = { text: null, image: null }

  async function refreshAccounts() {
    if (!db.getSetting('bufferKey')) return
    try {
      accounts = { list: await buffer.listChannels(), error: null }
    } catch (err) {
      accounts = { list: accounts.list, error: err.message }
      return
    }
    // Pick the obvious choice, and drop accounts that no longer exist in Buffer.
    const chosen = db.getSetting('buffer') ?? {}
    const next = {}
    for (const service of SERVICES) {
      const options = accounts.list.filter(a => a.service === service)
      const match = options.find(a => a.id === chosen[service]?.id) ?? options.find(a => !a.problem) ?? options[0]
      if (match) next[service] = toChoice(match)
    }
    if (JSON.stringify(next) !== JSON.stringify(chosen)) await db.setSetting('buffer', next)
  }

  const toChoice = ({ id, organizationId, service, name }) => ({ id, organizationId, service, name })

  function missing() {
    const list = []
    const chosen = db.getSetting('buffer') ?? {}
    if (whatsapp.status.state !== 'open') list.push('WhatsApp')
    if (!db.getSetting('group')) list.push('Group')
    if (!db.getSetting('channel')) list.push('WhatsApp Channel')
    for (const service of SERVICES) {
      const account = accounts.list.find(a => a.id === chosen[service]?.id)
      if (!chosen[service] || account?.problem) list.push(LABELS[service])
    }
    return list
  }

  async function state() {
    const { state, name, problem, qr: text } = whatsapp.status
    if (text !== qr.text) qr = { text, image: text && await QRCode.toDataURL(text, { margin: 1, width: 280 }) }
    const chosen = db.getSetting('buffer') ?? {}
    return {
      whatsapp: { state, name, problem, qr: qr.image },
      group: db.getSetting('group')?.name ?? null,
      groupId: db.getSetting('group')?.id ?? null,
      channel: db.getSetting('channel')?.name ?? null,
      buffer: {
        hasKey: Boolean(db.getSetting('bufferKey')),
        error: accounts.error,
        services: SERVICES.map(service => ({
          service,
          label: LABELS[service],
          chosen: chosen[service]?.id ?? null,
          options: accounts.list.filter(a => a.service === service).map(({ id, name, problem }) => ({ id, name, problem })),
        })),
      },
      missing: missing(),
      canLogOut: Boolean(login),
      posts: (await db.recentPosts()).map(p => ({
        id: p.id, caption: p.caption, sender: p.sender, state: p.state, createdAt: p.created_at, publishAt: p.publish_at,
        results: p.results.map(r => ({ target: r.target, label: LABELS[r.target], status: r.status, link: r.link, error: r.error })),
      })),
    }
  }

  const actions = {
    'GET /api/state': state,
    'GET /api/groups': () => whatsapp.listGroups(),
    'POST /api/group': async ({ id }) => {
      const group = (await whatsapp.listGroups()).find(g => g.id === id)
      if (!group) throw new Error('That group was not found. Reload the list.')
      if (db.getSetting('group')?.id !== id) await db.setSetting('group', { ...group, since: Date.now() })
    },
    'POST /api/channel': async ({ link }) => db.setSetting('channel', await whatsapp.findChannel(String(link ?? ''))),
    'POST /api/buffer-key': async ({ key }) => {
      const value = String(key ?? '').trim()
      if (!value) throw new Error('Paste the key first.')
      const previous = db.getSetting('bufferKey')
      await db.setSetting('bufferKey', value)
      await refreshAccounts()
      if (accounts.error) {
        const { error } = accounts
        await db.setSetting('bufferKey', previous ?? null)
        accounts = { ...accounts, error: null }
        throw new Error(error)
      }
    },
    'POST /api/buffer-refresh': refreshAccounts,
    'POST /api/buffer-account': ({ service, id }) => {
      const account = accounts.list.find(a => a.service === service && a.id === id)
      if (!account) throw new Error('That account was not found. Reload the list.')
      return db.setSetting('buffer', { ...db.getSetting('buffer'), [service]: toChoice(account) })
    },
    'POST /api/unlink': () => whatsapp.unlink(),
    'POST /api/retry': ({ id, target }) => publisher.retry(id, target),
    'POST /api/publish-now': ({ id }) => publisher.publishNow(id),
    'POST /api/cancel': ({ id }) => publisher.cancel(id),
  }

  async function handle(req, res) {
    const { pathname } = new URL(req.url, 'http://localhost')
    const json = (code, body, headers) => {
      res.writeHead(code, { ...headers, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify(body ?? {}))
    }

    for (const [name, value] of Object.entries(HEADERS)) res.setHeader(name, value)

    // For the server's own checks and for the service that keeps it awake.
    if (pathname === '/health') {
      res.writeHead(200, { 'Content-Type': 'text/plain' })
      return res.end('ok')
    }

    // Other websites open in the same browser must not be able to use this page.
    if (!login && !/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(req.headers.host ?? '')) return json(403, { error: 'Not allowed.' })
    if (req.method === 'POST' && req.headers['x-post-once'] !== '1') return json(403, { error: 'Not allowed.' })

    if (login) {
      if (req.method === 'POST' && pathname === '/api/login') {
        try {
          return json(200, {}, { 'Set-Cookie': await login.attempt((await readJson(req)).password) })
        } catch (err) {
          return json(400, { error: err.message })
        }
      }
      if (!login.isLoggedIn(req) && !(req.method === 'GET' && OPEN_FILES.includes(pathname))) {
        if (pathname !== '/') return json(401, { error: 'Log in first.' })
        res.writeHead(302, { Location: '/login' })
        return res.end()
      }
      if (req.method === 'POST' && pathname === '/api/logout') return json(200, {}, { 'Set-Cookie': login.clearCookie() })
    }
    if (req.method === 'POST' && !isActive()) {
      return json(400, { error: 'The app is still starting. Try again in a minute.' })
    }

    if (req.method === 'GET' && FILES[pathname]) {
      const [name, type] = FILES[pathname]
      const body = await readFile(new URL(name, PUBLIC))
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache' })
      return res.end(body)
    }

    const flyer = /^\/flyer\/(\d+)$/.exec(pathname)
    if (req.method === 'GET' && flyer) {
      const image = await db.readImage(Number(flyer[1]), 'original').catch(() => null)
      if (!image) return json(404, { error: 'Image not found.' })
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=86400' })
      return res.end(image)
    }

    const action = actions[`${req.method} ${pathname}`]
    if (!action) return json(404, { error: 'Not found.' })
    try {
      json(200, await action(req.method === 'POST' ? await readJson(req) : {}))
    } catch (err) {
      json(400, { error: err.message })
    }
  }

  const server = createServer((req, res) => {
    handle(req, res).catch(err => {
      logger.error({ err: err?.message }, 'Page error')
      if (!res.headersSent) res.writeHead(500)
      res.end()
    })
  })

  return { server, refreshAccounts }
}

async function readJson(req) {
  let text = ''
  for await (const chunk of req) {
    text += chunk
    if (text.length > 20_000) throw new Error('That is too long.')
  }
  return text ? JSON.parse(text) : {}
}
