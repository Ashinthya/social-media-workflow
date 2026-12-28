// Everything the app remembers. On a laptop that is a SQLite file, on a server a Postgres database.

import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { BufferJSON, initAuthCreds, proto, useSqliteAuthState } from 'baileys'
import { connectPostgres } from './postgres.js'

export const TARGETS = ['facebook', 'instagram', 'linkedin', 'channel']
export const LABELS = { facebook: 'Facebook', instagram: 'Instagram', linkedin: 'LinkedIn', channel: 'WhatsApp Channel' }

const LEASE_SECONDS = 45
const KEEP_IMAGES = 100 // posts whose flyers stay in the online database, which holds 500 MB

/*
 * Result status:
 *   pending      waiting to start
 *   publishing   in progress
 *   sent         confirmed live
 *   failed       did not go out, safe to retry
 *   unconfirmed  handed over, but no confirmation came back; a retry could post twice
 */

/** Opens the database at `url`, or the files in `dataDir` when there is no URL. */
export async function openDb({ url, dataDir }) {
  const store = url ? await openPostgres(url) : openSqlite(dataDir)
  const { run, batch, t } = store
  const settings = new Map()

  async function loadSettings() {
    const rows = await run(`SELECT key, value FROM ${t}settings`)
    settings.clear()
    for (const { key, value } of rows) settings.set(key, JSON.parse(value))
  }
  await loadSettings()

  async function withResults(posts) {
    if (!posts.length) return []
    const marks = posts.map((_, i) => `$${i + 1}`).join(', ')
    const rows = await run(`SELECT * FROM ${t}results WHERE post_id IN (${marks})`, posts.map(p => p.id))
    return posts.map(p => ({
      ...p,
      results: TARGETS.map(target => rows.find(r => r.post_id === p.id && r.target === target)).filter(Boolean),
    }))
  }

  const setters = fields => Object.keys(fields).map((name, i) => `${name} = $${i + 1}`).join(', ')
  const count = fields => Object.keys(fields).length

  return {
    loadSettings,
    getSetting: key => settings.get(key) ?? undefined,
    async setSetting(key, value) {
      await run(`INSERT INTO ${t}settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
        [key, JSON.stringify(value ?? null)])
      settings.set(key, value ?? null)
    },

    /** Returns the new post, or undefined when this message was already stored. */
    async addPost(p) {
      await batch([
        [`INSERT INTO ${t}posts (message_id, message, sender, caption, hash, created_at, publish_at, state)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (message_id) DO NOTHING`,
        [p.messageId, p.message ?? null, p.sender ?? null, p.caption, p.hash, p.createdAt, p.publishAt ?? null, p.publishAt ? 'scheduled' : 'queued']],
        ...TARGETS.map(target => [
          `INSERT INTO ${t}results (post_id, target) SELECT id, $2 FROM ${t}posts WHERE message_id = $1 ON CONFLICT DO NOTHING`,
          [p.messageId, target]]),
      ])
      const rows = await run(`SELECT * FROM ${t}posts WHERE message_id = $1 AND created_at = $2`, [p.messageId, p.createdAt])
      return (await withResults(rows))[0]
    },
    getPost: async id => (await withResults(await run(`SELECT * FROM ${t}posts WHERE id = $1`, [id])))[0],
    hasMessage: async id => (await run(`SELECT id FROM ${t}posts WHERE message_id = $1`, [id])).length > 0,
    isDuplicate: async (hash, since) => (await run(
      `SELECT p.id FROM ${t}posts p WHERE p.hash = $1 AND p.created_at > $2 AND p.state <> 'cancelled'
       AND (p.state <> 'done' OR EXISTS (SELECT 1 FROM ${t}results r WHERE r.post_id = p.id AND r.status IN ('sent', 'unconfirmed')))
       LIMIT 1`, [hash, since])).length > 0,
    recentPosts: async (limit = 30) => withResults(await run(`SELECT * FROM ${t}posts ORDER BY id DESC LIMIT $1`, [limit])),
    postsByState: async state => withResults(await run(`SELECT * FROM ${t}posts WHERE state = $1 ORDER BY publish_at, id`, [state])),
    updatePost: (id, fields) => run(`UPDATE ${t}posts SET ${setters(fields)} WHERE id = $${count(fields) + 1}`, [...Object.values(fields), id]),
    /** Marks a post as being published. Returns false when it was cancelled in the meantime. */
    claim: async id => (await run(
      `UPDATE ${t}posts SET state = 'publishing' WHERE id = $1 AND state <> 'cancelled' RETURNING id`, [id])).length > 0,
    /** Returns false when the post is not waiting for its time any more. */
    cancel: async id => (await run(
      `UPDATE ${t}posts SET state = 'cancelled' WHERE id = $1 AND state = 'scheduled' RETURNING id`, [id])).length > 0,
    updateResult: (id, target, fields) => run(
      `UPDATE ${t}results SET ${setters(fields)} WHERE post_id = $${count(fields) + 1} AND target = $${count(fields) + 2}`,
      [...Object.values(fields), id, target]),

    saveImages: store.saveImages,
    readImage: store.readImage,
    openSession: store.openSession,
    acquireLease: store.acquireLease,
    releaseLease: store.releaseLease,
    close: store.close,
  }
}

const tables = (t, { id, integer }) => [
  `CREATE TABLE IF NOT EXISTS ${t}settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS ${t}posts (
    id ${id},
    message_id TEXT NOT NULL UNIQUE,
    message TEXT,
    sender TEXT,
    caption TEXT NOT NULL,
    hash TEXT NOT NULL,
    created_at ${integer} NOT NULL,
    publish_at ${integer},
    state TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS ${t}results (
    post_id ${integer} NOT NULL REFERENCES ${t}posts(id),
    target TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    external_id TEXT,
    link TEXT,
    error TEXT,
    started_at ${integer},
    PRIMARY KEY (post_id, target)
  )`,
]

function openSqlite(dataDir) {
  const db = new DatabaseSync(join(dataDir, 'app.db'))
  db.exec('PRAGMA journal_mode = WAL')
  for (const sql of tables('', { id: 'INTEGER PRIMARY KEY AUTOINCREMENT', integer: 'INTEGER' })) db.exec(sql)

  const flyers = join(dataDir, 'flyers')
  const sessionPath = join(dataDir, 'whatsapp-session.db')
  const query = (sql, params = []) => db.prepare(sql.replace(/\$(\d+)/g, '?$1')).all(...params)

  return {
    t: '',
    run: async (sql, params) => query(sql, params),
    async batch(steps) {
      db.exec('BEGIN')
      try {
        const rows = steps.map(([sql, params]) => query(sql, params))
        db.exec('COMMIT')
        return rows
      } catch (err) {
        db.exec('ROLLBACK')
        throw err
      }
    },
    async saveImages(id, images) {
      await mkdir(flyers, { recursive: true })
      await Promise.all(Object.entries(images).map(([kind, data]) => writeFile(join(flyers, `${id}-${kind}.jpg`), data)))
    },
    readImage: (id, kind) => readFile(join(flyers, `${id}-${kind}.jpg`)),
    async openSession() {
      const auth = await useSqliteAuthState({ dbPath: sessionPath })
      return {
        ...auth,
        async clear() {
          auth.close()
          for (const suffix of ['', '-wal', '-shm']) await rm(sessionPath + suffix, { force: true })
        },
      }
    },
    // The fixed port already stops a second copy on the same computer.
    acquireLease: async () => true,
    releaseLease: async () => {},
    close: async () => db.close(),
  }
}

async function openPostgres(url) {
  const { run, batch, close } = connectPostgres(url)
  // A schema of its own: Supabase makes tables in "public" reachable through its web API.
  const t = 'post_once.'
  const owner = randomUUID()

  await run('CREATE SCHEMA IF NOT EXISTS post_once')
  for (const sql of [
    ...tables(t, { id: 'BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY', integer: 'BIGINT' }),
    `CREATE TABLE IF NOT EXISTS ${t}images (post_id BIGINT, kind TEXT, data BYTEA NOT NULL, PRIMARY KEY (post_id, kind))`,
    `CREATE TABLE IF NOT EXISTS ${t}session (type TEXT, id TEXT, value TEXT NOT NULL, PRIMARY KEY (type, id))`,
    `CREATE TABLE IF NOT EXISTS ${t}lease (id INTEGER PRIMARY KEY, owner TEXT NOT NULL, expires_at TIMESTAMPTZ NOT NULL)`,
  ]) await run(sql)

  /** Keeps the WhatsApp login in the database. See baileys.wiki/authentication/custom-auth-store */
  async function openSession() {
    const pack = value => JSON.stringify(value, BufferJSON.replacer)
    const unpack = text => JSON.parse(text, BufferJSON.reviver)
    const save = `INSERT INTO ${t}session (type, id, value) SELECT * FROM unnest($1::text[], $2::text[], $3::text[])
      ON CONFLICT (type, id) DO UPDATE SET value = excluded.value`

    const [saved] = await run(`SELECT value FROM ${t}session WHERE type = 'creds' AND id = 'creds'`)
    const creds = saved ? unpack(saved.value) : initAuthCreds()
    let open = true

    // One write at a time, so an older version can never overwrite a newer one.
    let last = Promise.resolve()
    const inOrder = work => {
      const next = last.then(() => (open ? work() : undefined))
      last = next.catch(() => {})
      return next
    }

    const keys = {
      async get(type, ids) {
        const rows = await run(`SELECT id, value FROM ${t}session WHERE type = $1 AND id = ANY($2::text[])`, [type, ids])
        return Object.fromEntries(rows.map(({ id, value }) => {
          const key = unpack(value)
          return [id, type === 'app-state-sync-key' ? proto.Message.AppStateSyncKeyData.fromObject(key) : key]
        }))
      },
      async set(data) {
        const changed = [[], [], []]
        const removed = [[], []]
        for (const [type, entries] of Object.entries(data)) {
          for (const [id, value] of Object.entries(entries ?? {})) {
            if (value) [type, id, pack(value)].forEach((part, i) => changed[i].push(part))
            else [type, id].forEach((part, i) => removed[i].push(part))
          }
        }
        const steps = []
        if (changed[0].length) steps.push([save, changed])
        if (removed[0].length) {
          steps.push([`DELETE FROM ${t}session s USING unnest($1::text[], $2::text[]) AS gone(type, id)
            WHERE s.type = gone.type AND s.id = gone.id`, removed])
        }
        if (steps.length) await inOrder(() => batch(steps))
      },
      async *listIds(type) {
        for (const { id } of await run(`SELECT id FROM ${t}session WHERE type = $1`, [type])) yield id
      },
    }

    return {
      state: { creds, keys },
      saveCreds: () => inOrder(() => run(save, [['creds'], ['creds'], [pack(creds)]])),
      close: () => { open = false },
      async clear() {
        open = false
        await last
        await run(`DELETE FROM ${t}session`)
      },
    }
  }

  return {
    t,
    run,
    batch,
    openSession,
    async saveImages(id, images) {
      const kinds = Object.keys(images)
      await run(`INSERT INTO ${t}images (post_id, kind, data) SELECT $1, * FROM unnest($2::text[], $3::bytea[])
        ON CONFLICT (post_id, kind) DO UPDATE SET data = excluded.data`, [id, kinds, kinds.map(k => images[k])])
      await run(`DELETE FROM ${t}images i WHERE post_id <= $1 AND NOT EXISTS
        (SELECT 1 FROM ${t}posts p WHERE p.id = i.post_id AND p.state <> 'done' AND p.state <> 'cancelled')`, [id - KEEP_IMAGES])
    },
    async readImage(id, kind) {
      const [row] = await run(`SELECT data FROM ${t}images WHERE post_id = $1 AND kind = $2`, [id, kind])
      if (!row) throw new Error('The flyer image is no longer stored.')
      return row.data
    },
    /** Only one running copy may publish. Returns false while another copy holds the lease. */
    async acquireLease() {
      const rows = await run(`INSERT INTO ${t}lease (id, owner, expires_at) VALUES (1, $1, now() + interval '${LEASE_SECONDS} seconds')
        ON CONFLICT (id) DO UPDATE SET owner = excluded.owner, expires_at = excluded.expires_at
        WHERE ${t}lease.owner = excluded.owner OR ${t}lease.expires_at < now() RETURNING owner`, [owner])
      return rows.length > 0
    },
    releaseLease: () => run(`DELETE FROM ${t}lease WHERE owner = $1`, [owner]),
    close,
  }
}
