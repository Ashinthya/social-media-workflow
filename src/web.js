// The setup and status page. It is only reachable from this computer.

import { createReadStream } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import QRCode from 'qrcode'
import { LABELS } from './db.js'

const PUBLIC = new URL('../public/', import.meta.url)
const FILES = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
}
const SERVICES = ['facebook', 'instagram', 'linkedin']

export function createWeb({ db, whatsapp, buffer, publisher, logger }) {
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
    db.setSetting('buffer', next)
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
      posts: db.recentPosts().map(p => ({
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
      if (db.getSetting('group')?.id !== id) db.setSetting('group', { ...group, since: Date.now() })
    },
    'POST /api/channel': async ({ link }) => db.setSetting('channel', await whatsapp.findChannel(String(link ?? ''))),
    'POST /api/buffer-key': async ({ key }) => {
      const value = String(key ?? '').trim()
      if (!value) throw new Error('Paste the key first.')
      const previous = db.getSetting('bufferKey')
      db.setSetting('bufferKey', value)
      await refreshAccounts()
      if (accounts.error) {
        const { error } = accounts
        db.setSetting('bufferKey', previous ?? null)
        accounts = { ...accounts, error: null }
        throw new Error(error)
      }
    },
    'POST /api/buffer-refresh': refreshAccounts,
    'POST /api/buffer-account': ({ service, id }) => {
      const account = accounts.list.find(a => a.service === service && a.id === id)
      if (!account) throw new Error('That account was not found. Reload the list.')
      db.setSetting('buffer', { ...db.getSetting('buffer'), [service]: toChoice(account) })
    },
    'POST /api/unlink': () => whatsapp.unlink(),
    'POST /api/retry': ({ id, target }) => { publisher.background(publisher.retry(id, target)) },
    'POST /api/publish-now': ({ id }) => { publisher.background(publisher.publishNow(id)) },
    'POST /api/cancel': ({ id }) => publisher.cancel(id),
  }

  async function handle(req, res) {
    const { pathname } = new URL(req.url, 'http://localhost')
    const json = (code, body) => {
      res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify(body ?? {}))
    }

    // Other websites open in the same browser must not be able to use this page.
    if (!/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(req.headers.host ?? '')) return json(403, { error: 'Not allowed.' })
    if (req.method === 'POST' && req.headers['x-post-once'] !== '1') return json(403, { error: 'Not allowed.' })

    if (req.method === 'GET' && FILES[pathname]) {
      const [name, type] = FILES[pathname]
      const body = await readFile(new URL(name, PUBLIC))
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache' })
      return res.end(body)
    }

    const flyer = /^\/flyer\/(\d+)$/.exec(pathname)
    if (req.method === 'GET' && flyer) {
      const stream = createReadStream(publisher.imagePath(Number(flyer[1])))
      stream.once('open', () => {
        res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=86400' })
        stream.pipe(res)
      })
      stream.once('error', () => (res.headersSent ? res.destroy() : json(404, { error: 'Image not found.' })))
      return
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
