import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { after, test } from 'node:test'
import sharp from 'sharp'
import { createBuffer } from '../src/buffer.js'
import { createPublisher } from '../src/publisher.js'
import { newDb } from './helpers.js'

const GROUP = '1@g.us'
const quiet = { info() {}, warn() {}, error() {} }
const flyer = await sharp({ create: { width: 1240, height: 1754, channels: 3, background: '#2060d0' } }).jpeg().toBuffer()
const cleanups = []
after(() => Promise.all(cleanups.map(fn => fn())))

/** The real publisher and Buffer client, with a fake Buffer server and a fake WhatsApp. */
async function setup({ fault = () => {}, channelResult = { status: 'sent', link: 'https://whatsapp.com/channel/x/1' } } = {}) {
  const fake = { uploads: [], posts: [] }
  let assets = 0
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const c of req) chunks.push(c)
    const body = Buffer.concat(chunks)
    const answer = (code, data, headers = {}) => { res.writeHead(code, headers); res.end(JSON.stringify(data)) }
    if (req.url === '/uploads') {
      const id = `asset${++assets}`
      const f = fault('upload', fake)
      if (f) return answer(f.code, {}, f.headers)
      const meta = await sharp(body).metadata()
      fake.uploads.push({ id, ratio: meta.width / meta.height, headers: req.headers })
      return answer(201, { id, status: 'ready' })
    }
    const { query, variables } = JSON.parse(body)
    const service = variables.input?.channelId ?? variables.input?.filter?.channelIds?.[0]
    if (query.includes('createPost')) {
      const f = fault('create', fake, service)
      if (f && !f.after) return f.message ? answer(200, { data: { createPost: { message: f.message } } }) : answer(f.code, {}, f.headers)
      const post = { id: `p${fake.posts.length + 1}`, createdAt: new Date().toISOString(), service, ...variables.input }
      fake.posts.push(post)
      return f ? res.destroy() : answer(200, { data: { createPost: { post: { id: post.id } } } })
    }
    if (query.includes('posts(first')) {
      if (fault('find', fake, service)) return res.destroy()
      return answer(200, { data: { posts: { edges: fake.posts.filter(p => p.channelId === service).map(node => ({ node })) } } })
    }
    const post = fake.posts.find(p => p.id === variables.id)
    const f = fault('status', fake, post.service)
    answer(200, { data: { post: f || { status: 'sent', externalLink: `https://${post.service}.com/p/1`, error: null } } })
  })
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  const url = `http://127.0.0.1:${server.address().port}`

  const said = []
  const channelPosts = []
  let n = 0
  const whatsapp = {
    newMessageId: () => `wa${++n}`,
    download: async () => flyer,
    reply: async (_, text) => { said.push(text) },
    react: async () => {},
    postToChannel: async p => { channelPosts.push(p); return typeof channelResult === 'function' ? channelResult(channelPosts.length) : channelResult },
  }
  const sleep = () => new Promise(r => setImmediate(r))
  const db = await newDb()
  await db.setSetting('group', { id: GROUP, name: 'Test', since: Date.now() - 1000 })
  await db.setSetting('channel', { id: 'c@newsletter', name: 'C', invite: 'x' })
  await db.setSetting('buffer', Object.fromEntries(['facebook', 'instagram', 'linkedin'].map(s => [s, { id: s, organizationId: 'org', service: s, name: s }])))
  const buffer = createBuffer({ getKey: () => 'key', apiUrl: url, uploadUrl: `${url}/uploads`, sleep })
  const publisher = createPublisher({ db, whatsapp, buffer, logger: quiet, sleep })
  let open = true
  const close = async () => { if (open) { open = false; server.closeAllConnections(); server.close(); await db.close() } }
  cleanups.push(close)

  let mid = 0
  const send = (text, extra = {}) => {
    const id = extra.id ?? `m${++mid}`
    return publisher.onMessage({
      id, groupId: GROUP, sender: 'Ali', text, hasImage: true, timestamp: Date.now(),
      raw: { key: { id, remoteJid: GROUP }, message: {} }, ...extra,
    })
  }
  const statuses = async id => Object.fromEntries((await db.getPost(id)).results.map(r => [r.target, r.status]))
  return { fake, said, channelPosts, db, publisher, send, statuses, close }
}

const ALL_SENT = { facebook: 'sent', instagram: 'sent', linkedin: 'sent', channel: 'sent' }

test('a real flyer goes to all four platforms and is reported', async () => {
  const t = await setup()
  await t.send('#post *Big* event')
  assert.deepEqual(await t.statuses(1), ALL_SENT)
  assert.equal(t.fake.posts.length, 3)
  for (const p of t.fake.posts) {
    assert.equal(p.text, 'Big event')
    assert.equal(p.mode, 'shareNow')
    assert.equal(p.schedulingType, 'automatic')
  }
  const ig = t.fake.posts.find(p => p.service === 'instagram')
  assert.deepEqual(ig.metadata, { instagram: { type: 'post', shouldShareToFeed: true } })
  assert.ok(t.fake.uploads.find(u => u.id === ig.assets[0].image.id).ratio >= 0.8)
  assert.equal(t.channelPosts[0].caption, '*Big* event')
  assert.match(t.said[0], /Published everywhere[\s\S]*✅ Facebook[\s\S]*✅ Instagram[\s\S]*✅ LinkedIn[\s\S]*✅ WhatsApp Channel/)
})

test('random chat, other groups and old messages are not published', async () => {
  const t = await setup()
  await t.send('hello', { hasImage: false })
  await t.send('')
  await t.send('nice photo')
  await t.send('#post no image', { hasImage: false })
  await t.send('#post')
  await t.send('#post x', { groupId: '2@g.us' })
  await t.send('#post x', { timestamp: Date.now() - 7 * 3_600_000 })
  assert.equal((await t.db.recentPosts()).length, 0)
  assert.equal(t.fake.posts.length + t.channelPosts.length, 0)
  assert.equal(t.said.length, 3, 'helps only where someone seems to be trying to post')
})

test('the same message or flyer is never published twice', async () => {
  const t = await setup()
  await Promise.all([t.send('#post Hi', { id: 'same' }), t.send('#post Hi', { id: 'same' })])
  await t.send('#post Hi', { id: 'same' })
  await t.send('#post Hi')
  assert.equal(t.fake.posts.length, 3)
  assert.equal(t.channelPosts.length, 1)
  await t.send('#post Different caption')
  assert.equal(t.channelPosts.length, 2)
})

test('one platform failing does not stop the others, and can be retried alone', async () => {
  let broken = true
  const t = await setup({ fault: (step, _, s) => step === 'create' && s === 'linkedin' && broken && { message: 'Channel disconnected' } })
  await t.send('#post Hi')
  assert.deepEqual(await t.statuses(1), { ...ALL_SENT, linkedin: 'failed' })
  assert.match(t.said[0], /not everything[\s\S]*❌ LinkedIn\nChannel disconnected/)
  broken = false
  await t.publisher.retry(1, 'linkedin')
  await t.publisher.settle()
  assert.deepEqual(await t.statuses(1), ALL_SENT)
  assert.equal(t.fake.posts.length, 3)
  await assert.rejects(t.publisher.retry(1, 'linkedin'))
})

test('a platform refusing the post later is reported with the reason', async () => {
  const t = await setup({ fault: (step, _, s) => step === 'status' && s === 'instagram' && { status: 'error', error: { message: 'Aspect ratio' } } })
  await t.send('#post Hi')
  assert.equal((await t.statuses(1)).instagram, 'failed')
  assert.match(t.said[0], /❌ Instagram\nAspect ratio/)
})

test('a lost answer does not cause a double post', async () => {
  let lost = 0
  const t = await setup({ fault: (step, _, s) => step === 'create' && s === 'facebook' && !lost++ && { after: true } })
  await t.send('#post Hi')
  assert.deepEqual(await t.statuses(1), ALL_SENT)
  assert.equal(t.fake.posts.filter(p => p.service === 'facebook').length, 1)
})

test('when nobody can tell, the post is marked unconfirmed, and checking again does not repeat it', async () => {
  let down = true
  const t = await setup({ fault: (step, _, s) => s === 'facebook' && down && ((step === 'create' && { after: true }) || step === 'find') })
  await t.send('#post Hi')
  assert.equal((await t.statuses(1)).facebook, 'unconfirmed')
  down = false
  await t.publisher.retry(1, 'facebook')
  await t.publisher.settle()
  assert.deepEqual(await t.statuses(1), ALL_SENT)
  assert.equal(t.fake.posts.filter(p => p.service === 'facebook').length, 1)
})

test('short outages and rate limits are retried', async () => {
  let a = 0, b = 0
  const t = await setup({ fault: (step, _, s) => (step === 'upload' && a++ < 2 && { code: 503 })
    || (step === 'create' && s === 'linkedin' && b++ < 1 && { code: 429, headers: { 'Retry-After': '2' } }) })
  await t.send('#post Hi')
  assert.deepEqual(await t.statuses(1), ALL_SENT)
  assert.equal(t.fake.posts.length, 3)
})

test('schedules, publishes when due, and obeys #now and #cancel', async () => {
  const t = await setup()
  const soon = new Date(Date.now() + 3 * 3_600_000).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })
  await t.send(`#post ${soon} One`)
  await t.send(`#post ${soon} Two`)
  await t.send(`#post ${soon} Three`)
  assert.match(t.said[0], /Scheduled for/)
  assert.equal(t.fake.posts.length, 0)
  await t.send('#cancel', { hasImage: false })
  assert.equal((await t.db.getPost(3)).state, 'cancelled')
  await t.send('#now', { hasImage: false })
  await t.publisher.settle()
  assert.deepEqual(await t.statuses(2), ALL_SENT)
  await t.db.updatePost(1, { publish_at: Date.now() - 1 })
  const stop = t.publisher.start()
  while ((await t.db.getPost(1)).state !== 'done') await new Promise(r => setTimeout(r, 20))
  stop()
  assert.deepEqual(await t.statuses(1), ALL_SENT)
})

test('a restart finishes interrupted work without repeating it', async () => {
  const one = await setup()
  await one.send('#post Hi')
  const { external_id } = (await one.db.getPost(1)).results.find(r => r.target === 'facebook')
  await one.db.updatePost(1, { state: 'publishing' })
  await one.db.updateResult(1, 'facebook', { status: 'publishing', external_id: null, started_at: Date.now() }) // created, answer not saved
  await one.db.updateResult(1, 'linkedin', { status: 'pending', external_id: null })
  await one.db.updateResult(1, 'channel', { status: 'publishing', external_id: 'wa1' })
  const before = one.fake.posts.length
  const stop = one.publisher.start()
  while ((await one.db.getPost(1)).state !== 'done') await new Promise(r => setTimeout(r, 20))
  stop()
  assert.deepEqual(await one.statuses(1), { ...ALL_SENT, channel: 'unconfirmed' })
  assert.equal((await one.db.getPost(1)).results.find(r => r.target === 'facebook').external_id, external_id)
  assert.equal(one.fake.posts.length, before + 1, 'only LinkedIn was posted again')
  assert.equal(one.channelPosts.length, 1)
})

test('a cancelled post stays cancelled, and settle waits for running work', async () => {
  const t = await setup()
  const later = new Date(Date.now() + 3 * 3_600_000).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })
  await t.send(`#post ${later} One`)
  await t.publisher.cancel(1)
  await assert.rejects(t.publisher.cancel(1))
  await assert.rejects(t.publisher.publishNow(1))
  assert.equal(await t.db.claim(1), false)
  const sending = t.send('#post Two')
  await t.publisher.settle()
  assert.deepEqual(await t.statuses(2), ALL_SENT)
  await sending
})

test('says so in the group when a flyer cannot be saved', async () => {
  const t = await setup()
  const { saveImages } = t.db
  t.db.saveImages = async () => { throw new Error('database is away') }
  await t.send('#post Hello')
  assert.equal((await t.db.getPost(1)).state, 'cancelled')
  assert.match(t.said.at(-1), /while saving that flyer/)
  t.db.saveImages = saveImages
  await t.send('#post Hello')
  assert.deepEqual(await t.statuses(2), ALL_SENT, 'sending it again works')
})
