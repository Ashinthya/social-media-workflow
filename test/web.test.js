import assert from 'node:assert/strict'
import { request } from 'node:http'
import { after, before, test } from 'node:test'
import { createLogin } from '../src/login.js'
import { createWeb } from '../src/web.js'
import { newDb } from './helpers.js'

const db = await newDb()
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
const { server } = createWeb({ db, whatsapp, buffer, publisher: {}, logger: { error() {} } })
let mainPort
before(async () => { await new Promise(r => server.listen(0, '127.0.0.1', r)); mainPort = server.address().port })
after(() => { server.closeAllConnections(); server.close(); return db.close() })

const call = (method, path, body, headers = { 'X-Post-Once': '1' }, port = mainPort) => new Promise((resolve, reject) => {
  const req = request({ port, host: '127.0.0.1', method, path, headers }, async res => {
    let text = ''
    for await (const c of res) text += c
    resolve({ code: res.statusCode, headers: res.headers, text, json: () => JSON.parse(text) })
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

test('on a server, everything needs the password', async () => {
  const login = createLogin({ password: 'a long password', db, delay: 1 })
  await login.prepare()
  let active = false
  const { server } = createWeb({ db, whatsapp, buffer, publisher: {}, logger: { error() {} }, login, isActive: () => active })
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  const { port } = server.address()
  const ask = (method, path, body, headers = {}) => call(method, path, body, { 'X-Post-Once': '1', Host: 'app.example', ...headers }, port)

  assert.equal((await ask('GET', '/health')).text, 'ok')
  assert.equal((await ask('HEAD', '/health')).code, 200)
  assert.equal((await ask('GET', '/')).headers.location, '/login')
  for (const path of ['/login', '/login.js', '/style.css']) assert.equal((await ask('GET', path)).code, 200)
  for (const path of ['/api/state', '/api/groups', '/flyer/1', '/app.js']) assert.equal((await ask('GET', path)).code, 401, path)
  assert.equal((await ask('POST', '/api/buffer-key', { key: 'x' })).code, 401)
  assert.equal((await ask('POST', '/api/login', { password: 'wrong' })).code, 400)
  assert.equal((await ask('POST', '/api/login', { password: 'a long password' }, { 'X-Post-Once': '' })).code, 403)

  const ok = await ask('POST', '/api/login', { password: 'a long password' })
  const set = ok.headers['set-cookie'][0]
  assert.match(set, /HttpOnly; Secure; SameSite=Strict/)
  const Cookie = set.split(';')[0]
  assert.equal((await ask('GET', '/api/state', null, { Cookie })).json().canLogOut, true)
  assert.match((await ask('POST', '/api/group', { id: 'g1' }, { Cookie })).json().error, /still starting/)
  active = true
  assert.equal((await ask('POST', '/api/group', { id: 'g1' }, { Cookie })).code, 200)
  for (const bad of [Cookie.replace(/=\d/, '=9'), Cookie.slice(0, -1) + (Cookie.endsWith('0') ? '1' : '0'), 'post_once=1.' + '0'.repeat(64)]) {
    assert.equal((await ask('GET', '/api/state', null, { Cookie: bad })).code, 401)
  }
  const changed = createLogin({ password: 'another password', db })
  assert.equal(changed.isLoggedIn({ headers: { cookie: Cookie } }), false, 'a new password logs everyone out')
  server.closeAllConnections()
  server.close()
})
