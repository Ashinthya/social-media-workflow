import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { openDb } from '../src/db.js'
import { connectPostgres } from '../src/postgres.js'
import { newPlace, TEST_DATABASE_URL } from './helpers.js'

const place = await newPlace()
const open = []
const openAgain = async () => { const db = await openDb(place); open.push(db); return db }
after(() => Promise.all(open.map(db => db.close())))

test('settings, posts and images survive a restart', async () => {
  const a = await openAgain()
  await a.setSetting('group', { id: 'g', since: 1_900_000_000_000 })
  await a.setSetting('empty', null)
  const post = await a.addPost({ messageId: 'm', caption: 'Hi 😀', hash: 'h', createdAt: 1_900_000_000_000 })
  await a.saveImages(post.id, { original: Buffer.from([1, 2, 255]), instagram: Buffer.from([4]) })
  const b = await openAgain()
  assert.deepEqual(b.getSetting('group'), { id: 'g', since: 1_900_000_000_000 })
  assert.equal(b.getSetting('empty'), undefined)
  const found = await b.getPost(post.id)
  assert.equal(found.created_at, 1_900_000_000_000)
  assert.equal(found.caption, 'Hi 😀')
  assert.deepEqual(found.results.map(r => [r.post_id, r.target, r.status]), ['facebook', 'instagram', 'linkedin', 'channel'].map(t => [post.id, t, 'pending']))
  assert.deepEqual([...await b.readImage(post.id, 'original')], [1, 2, 255])
  await assert.rejects(b.readImage(99, 'original'))
  assert.equal(await b.addPost({ messageId: 'm', caption: 'x', hash: 'x', createdAt: 5 }), undefined)
  assert.equal((await b.recentPosts()).length, 1)
})

test('the WhatsApp login is stored completely and can be cleared', async () => {
  const db = await openAgain()
  const first = await db.openSession()
  const { noiseKey } = first.state.creds
  first.state.creds.nextPreKeyId = 41
  first.saveCreds()
  first.state.creds.nextPreKeyId = 42
  await first.saveCreds()
  await first.state.keys.set({
    'pre-key': Object.fromEntries(Array.from({ length: 812 }, (_, i) => [i, { public: Buffer.from([1]), private: Buffer.from([i % 256]) }])),
    session: { 'a.1': Buffer.from('one'), 'b.1': Buffer.from('two') },
    'app-state-sync-key': { k: { keyData: Buffer.from([7]), timestamp: 5 } },
  })
  await first.state.keys.set({ session: { 'a.1': Buffer.from('new'), 'b.1': null } })
  await first.close()

  const again = await db.openSession()
  assert.deepEqual(Buffer.from(again.state.creds.noiseKey.private), Buffer.from(noiseKey.private))
  assert.equal(again.state.creds.nextPreKeyId, 42)
  const session = await again.state.keys.get('session', ['a.1', 'b.1', 'c.1'])
  assert.equal(Buffer.from(session['a.1']).toString(), 'new')
  assert.ok(!session['b.1'] && !session['c.1'])
  assert.deepEqual([...(await again.state.keys.get('pre-key', ['811']))['811'].private], [811 % 256])
  assert.deepEqual([...(await again.state.keys.get('app-state-sync-key', ['k'])).k.keyData], [7])
  await again.clear()
  const fresh = await db.openSession()
  assert.notDeepEqual(Buffer.from(fresh.state.creds.noiseKey.private), Buffer.from(noiseKey.private))
  assert.ok(!(await fresh.state.keys.get('session', ['a.1']))['a.1'])
  await fresh.close()
})

test('only one copy may work at a time', { skip: !TEST_DATABASE_URL }, async () => {
  const [a, b] = [await openAgain(), await openAgain()]
  assert.equal(await a.acquireLease(), true)
  assert.equal(await a.acquireLease(), true)
  assert.equal(await b.acquireLease(), false)
  await b.releaseLease()
  assert.equal(await b.acquireLease(), false, 'a copy cannot release what it does not hold')
  await a.releaseLease()
  assert.equal(await b.acquireLease(), true)
  const { run, close } = connectPostgres(place.url)
  await run("UPDATE post_once.lease SET expires_at = now() - interval '1 second'")
  assert.equal(await a.acquireLease(), true, 'a crashed copy does not block forever')
  await run('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE pid <> pg_backend_pid() AND datname = current_database()')
  assert.equal(await a.hasMessage('m'), true, 'a dropped connection is repaired')
  await close()
})

test('explains a wrong database address', () => {
  assert.throws(() => connectPostgres('nonsense'), /not a valid address/)
  for (const word of ['YOUR-PASSWORD', 'YOUR-DATABASE-PASSWORD']) {
    assert.throws(() => connectPostgres(`postgresql://postgres.x:[${word}]@host:5432/postgres`), /placeholder/)
  }
})
