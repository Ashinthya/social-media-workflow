import assert from 'node:assert/strict'
import { request } from 'node:http'
import { after, before, test } from 'node:test'
import { openDb } from '../src/db.js'
import { createWeb } from '../src/web.js'

const db = openDb(':memory:')
const accounts = [
  { id: 'f1', organizationId: 'o', service: 'facebook', name: 'Page', problem: null },
  { id: 'i0', organizationId: 'o', service: 'instagram', name: 'Personal', problem: 'personal account' },
  { id: 'i1', organizationId: 'o', service: 'instagram', name: 'Creator', problem: null },
  { id: 'l1', organizationId: 'o', service: 'linkedin', name: 'Test', problem: null },
]
let badKey = false
const whatsapp = {
  status: { state: 'open', qr: null, name: 'Bot', problem: null },
  listGroups: async () => [{ id: 'g1', name: 'Flyers' }],
  findChannel: async link => { if (!link.includes('/channel/')) throw new Error('Not a link'); return { id: 'c1', name: 'News', invite: 'x' } },
}
const buffer = { listChannels: async () => { if (badKey) throw new Error('Key rejected'); return accounts } }
const { server } = createWeb({ db, whatsapp, buffer, publisher: { imagePath: id => `nowhere/${id}.jpg` }, logger: { error() {} } })
let port
before(async () => { await new Promise(r => server.listen(0, '127.0.0.1', r)); port = server.address().port })
after(() => { server.closeAllConnections(); server.close(); db.close() })

const call = (method, path, body, headers = { 'X-Post-Once': '1' }) => new Promise((resolve, reject) => {
  const req = request({ port, host: '127.0.0.1', method, path, headers }, async res => {
    let text = ''
    for await (const c of res) text += c
    resolve({ code: res.statusCode, text, json: () => JSON.parse(text) })
  })
  req.on('error', reject)
  req.end(body && JSON.stringify(body))
})

test('setup goes from nothing to ready', async () => {
  assert.equal((await call('GET', '/api/state')).json().missing.length, 5)
  assert.equal((await call('POST', '/api/group', { id: 'nope' })).code, 400)
  assert.equal((await call('POST', '/api/group', { id: 'g1' })).code, 200)
  assert.equal((await call('POST', '/api/channel', { link: 'hello' })).json().error, 'Not a link')
  assert.equal((await call('POST', '/api/channel', { link: 'https://whatsapp.com/channel/x' })).code, 200)
  assert.equal((await call('POST', '/api/buffer-key', { key: ' secret-key ' })).code, 200)
  const res = await call('GET', '/api/state')
  assert.deepEqual(res.json().missing, [])
  assert.equal(res.json().buffer.services[1].chosen, 'i1', 'skips the account that cannot publish')
  assert.ok(!res.text.includes('secret-key'), 'the key never leaves the app')
})

test('a bad new key does not replace a working one', async () => {
  badKey = true
  assert.equal((await call('POST', '/api/buffer-key', { key: 'bad' })).json().error, 'Key rejected')
  badKey = false
  assert.equal(db.getSetting('bufferKey'), 'secret-key')
})

test('choosing the same group again keeps the start time', async () => {
  const before = db.getSetting('group').since
  await call('POST', '/api/group', { id: 'g1' })
  assert.equal(db.getSetting('group').since, before)
})

test('other websites cannot use the page', async () => {
  assert.equal((await call('POST', '/api/buffer-key', { key: 'x' }, {})).code, 403)
  assert.equal((await call('GET', '/api/state', null, { Host: 'evil.example' })).code, 403)
})

test('serves the page and nothing outside it', async () => {
  for (const path of ['/', '/app.js', '/style.css']) assert.equal((await call('GET', path)).code, 200)
  for (const path of ['/../package.json', '/data/app.db', '/flyer/../1', '/flyer/99']) assert.equal((await call('GET', path)).code, 404)
})
