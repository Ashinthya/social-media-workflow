// The WhatsApp side: reads the group, replies in it, and posts to the Channel.

import makeWASocket, {
  BufferJSON, DisconnectReason, extractMessageContent, generateMessageIDV2, makeCacheableSignalKeyStore, toNumber,
} from 'baileys'

const ACK = 2 // WhatsApp's server has the message
const FAILED = 0

export const packMessage = message => JSON.stringify(message, BufferJSON.replacer)
export const unpackMessage = text => (text ? JSON.parse(text, BufferJSON.reviver) : undefined)

export function createWhatsApp({ openSession, logger, onMessage }) {
  const status = { state: 'connecting', qr: null, name: null, problem: null }
  const sent = new Map() // our own recent messages: id -> content, for WhatsApp's resend requests
  const acks = new Map() // message id -> { status, serverId }
  const waiters = new Map()
  const groups = new Map()
  let sock
  let auth
  let stopping = false

  const keep = (map, key, value, max = 300) => {
    map.set(key, value)
    if (map.size > max) map.delete(map.keys().next().value)
  }

  async function start() {
    const session = await openSession()
    auth = session
    const current = makeWASocket({
      auth: { creds: session.state.creds, keys: makeCacheableSignalKeyStore(session.state.keys, logger) },
      autoConnect: false,
      markOnlineOnConnect: false,
      logger,
      cachedGroupMetadata: async jid => groups.get(jid),
      getMessage: async key => sent.get(key.id),
    })
    sock = current
    current.ev.on('creds.update', async () => {
      try {
        await session.saveCreds()
      } catch (err) {
        logger.error({ err: err?.message }, 'Could not save the WhatsApp login')
      }
    })
    current.ev.on('connection.update', update => onConnection(current, update))
    current.ev.on('messages.upsert', ({ messages }) => {
      for (const m of messages) {
        noteAck(m.key, m.status)
        deliver(m)
      }
    })
    current.ev.on('messages.update', updates => {
      for (const { key, update } of updates) noteAck({ ...key, ...update.key }, update.status)
    })
    // Members changed: forget the stored list so replies reach everyone.
    current.ev.on('group-participants.update', ({ id }) => refreshGroup(id))
    current.ev.on('groups.update', updates => updates.forEach(g => refreshGroup(g.id)))
    connect(current)
  }

  // Baileys reconnects by itself; this rejects only when it has given up.
  function connect(current) {
    current.connect().catch(err => logger.warn({ err: err?.message }, 'WhatsApp connection stopped'))
  }

  function onConnection(current, { connection, qr, lastDisconnect, loginFailure, passkeyRequired }) {
    if (current !== sock) return
    if (qr) Object.assign(status, { state: 'qr', qr, problem: null })
    if (passkeyRequired) {
      status.problem = 'WhatsApp wants a passkey for this number, which this app cannot give. Use another spare number.'
    }
    if (loginFailure?.kind === 'banned' || loginFailure?.kind === 'temporarily-banned') {
      status.problem = 'WhatsApp has restricted this number. Open WhatsApp on the phone for details.'
    }
    if (connection === 'connecting') Object.assign(status, { state: 'connecting', qr: null })
    if (connection === 'open') {
      Object.assign(status, { state: 'open', qr: null, problem: null, name: current.user?.name ?? current.user?.id?.split(/[:@]/)[0] ?? null })
      loadGroups().catch(err => logger.warn({ err: err?.message }, 'Could not load groups'))
    }
    if (connection === 'close' && !stopping) onClosed(current, lastDisconnect?.error?.output?.statusCode)
  }

  function onClosed(current, code) {
    Object.assign(status, { state: 'connecting', qr: null })
    if (code === DisconnectReason.loggedOut) {
      relink().catch(err => logger.error({ err: err?.message }, 'Could not reset the WhatsApp session'))
    } else if (code === DisconnectReason.connectionReplaced) {
      Object.assign(status, { state: 'stopped', problem: 'Another copy of this app is using this number. Close it, then restart this one.' })
    } else if (code === DisconnectReason.forbidden || code === DisconnectReason.multideviceMismatch) {
      Object.assign(status, { state: 'stopped', problem: status.problem ?? 'WhatsApp refused the connection. Open WhatsApp on the phone, then restart this app.' })
    } else if (!auth.state.creds.account) {
      // Nobody scanned in time, so ask for a fresh QR code.
      setTimeout(() => current === sock && !stopping && connect(current), 2000)
    }
  }

  /** Forgets the linked number and shows a new QR code. */
  async function relink() {
    const old = sock
    sock = undefined
    Object.assign(status, { state: 'connecting', qr: null, name: null })
    await old?.destroy()
    await auth.clear()
    groups.clear()
    await start()
  }

  async function unlink() {
    await sock?.logout().catch(() => {})
  }

  function noteAck(key, value) {
    if (!key?.id || !key.fromMe) return
    const ack = { status: value, serverId: key.server_id }
    if (value !== FAILED && !(value >= ACK) && !ack.serverId) return
    keep(acks, key.id, ack)
    waiters.get(key.id)?.(ack)
  }

  function deliver(m) {
    if (!m.key?.remoteJid?.endsWith('@g.us') || !m.message || sent.has(m.key.id)) return
    const content = extractMessageContent(m.message)
    const document = content?.documentMessage?.mimetype?.startsWith('image/') ? content.documentMessage : null
    const image = content?.imageMessage ?? document
    Promise.resolve(onMessage({
      id: m.key.id,
      groupId: m.key.remoteJid,
      sender: m.pushName || (m.key.fromMe ? status.name : null) || 'Group member',
      text: image?.caption ?? content?.conversation ?? content?.extendedTextMessage?.text ?? '',
      hasImage: Boolean(image),
      timestamp: toNumber(m.messageTimestamp) * 1000,
      raw: m,
    })).catch(err => logger.error({ err: err?.message }, 'Could not handle a group message'))
  }

  async function loadGroups() {
    const all = await live().groupFetchAllParticipating()
    for (const [id, g] of Object.entries(all)) groups.set(id, g)
    return Object.values(all).map(g => ({ id: g.id, name: g.subject })).sort((a, b) => a.name.localeCompare(b.name))
  }

  async function refreshGroup(id) {
    groups.delete(id)
    try {
      groups.set(id, await live().groupMetadata(id))
    } catch { /* Baileys fetches it when sending */ }
  }

  function live() {
    if (status.state !== 'open' || !sock) throw new Error('WhatsApp is not connected.')
    return sock
  }

  async function whenOpen(timeout = 60_000) {
    const end = Date.now() + timeout
    while (status.state !== 'open') {
      if (Date.now() > end || status.state === 'qr' || status.state === 'stopped') {
        throw new Error('WhatsApp is not connected. Open the setup page.')
      }
      await new Promise(resolve => setTimeout(resolve, 500))
    }
    return sock
  }

  async function send(jid, content, options = {}) {
    const socket = await whenOpen()
    const messageId = options.messageId ?? generateMessageIDV2(socket.user?.id)
    keep(sent, messageId, undefined)
    const result = await socket.sendMessage(jid, content, { ...options, messageId })
    keep(sent, messageId, result?.message)
    return result
  }

  /** Looks up a Channel from its link and checks that this number may post in it. */
  async function findChannel(link) {
    const code = /whatsapp\.com\/channel\/([\w-]+)/i.exec(link)?.[1]
    if (!code) throw new Error('That is not a Channel link. It looks like https://whatsapp.com/channel/...')
    const found = await live().newsletterMetadata('invite', code).catch(() => null)
    if (!found) throw new Error('WhatsApp could not find that Channel. Check the link.')
    const role = found.viewer_metadata?.role
    if (role && role !== 'OWNER' && role !== 'ADMIN') {
      throw new Error('The linked number is not an admin of that Channel. Make it an admin first.')
    }
    return { id: found.id, name: found.thread_metadata?.name?.text ?? found.name ?? 'Channel', invite: code }
  }

  /** Sends the flyer and waits for WhatsApp to confirm it. Status is 'sent', 'failed' or 'unconfirmed'. */
  async function postToChannel({ channel, image, caption, messageId, timeout = 60_000 }) {
    const confirmed = new Promise(resolve => {
      const timer = setTimeout(() => resolve(null), timeout)
      const done = ack => {
        clearTimeout(timer)
        resolve(ack)
      }
      waiters.set(messageId, done)
    })
    try {
      await send(channel.id, { image, caption }, { messageId })
      const ack = acks.get(messageId) ?? await confirmed
      if (!ack) return { status: 'unconfirmed', error: 'WhatsApp did not confirm the post. Check the Channel.' }
      if (ack.status === FAILED) return { status: 'failed', error: 'WhatsApp refused the post. Is this number an admin of the Channel?' }
      const link = channel.invite && `https://whatsapp.com/channel/${channel.invite}${ack.serverId ? `/${ack.serverId}` : ''}`
      return { status: 'sent', link: link || null }
    } finally {
      waiters.get(messageId)?.(null) // clears the timer when sending failed
      waiters.delete(messageId)
    }
  }

  return {
    status,
    start,
    unlink,
    listGroups: loadGroups,
    findChannel,
    postToChannel,
    newMessageId: () => generateMessageIDV2(sock?.user?.id),
    download: raw => live().downloadMediaMessage(raw, 'buffer', {}),
    reply: (jid, text, raw) => send(jid, { text }, raw && { quoted: raw }),
    react: (raw, emoji) => send(raw.key.remoteJid, { react: { text: emoji, key: raw.key } }),
    async stop() {
      stopping = true
      await sock?.destroy()
      await auth?.saveCreds()
      auth?.close()
    },
  }
}
