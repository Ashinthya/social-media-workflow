import { DatabaseSync } from 'node:sqlite'

export const TARGETS = ['facebook', 'instagram', 'linkedin', 'channel']
export const LABELS = { facebook: 'Facebook', instagram: 'Instagram', linkedin: 'LinkedIn', channel: 'WhatsApp Channel' }

/*
 * Result status:
 *   pending      waiting to start
 *   publishing   in progress
 *   sent         confirmed live
 *   failed       did not go out, safe to retry
 *   unconfirmed  handed over, but no confirmation came back; a retry could post twice
 */
export function openDb(path) {
  const db = new DatabaseSync(path)
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS posts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      message_id TEXT NOT NULL UNIQUE,
      message TEXT,
      sender TEXT,
      caption TEXT NOT NULL,
      hash TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      publish_at INTEGER,
      state TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS results (
      post_id INTEGER NOT NULL REFERENCES posts(id),
      target TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      external_id TEXT,
      link TEXT,
      error TEXT,
      started_at INTEGER,
      PRIMARY KEY (post_id, target)
    );
  `)

  const sql = {
    getSetting: db.prepare('SELECT value FROM settings WHERE key = ?'),
    setSetting: db.prepare('INSERT INTO settings VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'),
    addPost: db.prepare(`INSERT OR IGNORE INTO posts (message_id, message, sender, caption, hash, created_at, publish_at, state)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`),
    addResult: db.prepare('INSERT INTO results (post_id, target) VALUES (?, ?)'),
    post: db.prepare('SELECT * FROM posts WHERE id = ?'),
    hasMessage: db.prepare('SELECT 1 FROM posts WHERE message_id = ?'),
    results: db.prepare('SELECT * FROM results WHERE post_id = ?'),
    recent: db.prepare('SELECT * FROM posts ORDER BY id DESC LIMIT ?'),
    byState: db.prepare('SELECT * FROM posts WHERE state = ? ORDER BY publish_at, id'),
    duplicate: db.prepare(`SELECT p.id FROM posts p WHERE p.hash = ? AND p.created_at > ? AND p.state != 'cancelled'
      AND (p.state != 'done' OR EXISTS (SELECT 1 FROM results r WHERE r.post_id = p.id AND r.status IN ('sent', 'unconfirmed')))`),
  }

  const update = (table, where) => (fields, ...keys) => {
    const names = Object.keys(fields)
    db.prepare(`UPDATE ${table} SET ${names.map(n => `${n} = ?`).join(', ')} WHERE ${where}`)
      .run(...names.map(n => fields[n]), ...keys)
  }
  const updatePost = update('posts', 'id = ?')
  const updateResult = update('results', 'post_id = ? AND target = ?')

  const withResults = post => {
    if (!post) return undefined
    const rows = sql.results.all(post.id)
    return { ...post, results: TARGETS.map(t => rows.find(r => r.target === t)).filter(Boolean) }
  }

  return {
    getSetting: key => {
      const row = sql.getSetting.get(key)
      return row ? JSON.parse(row.value) : undefined
    },
    setSetting: (key, value) => sql.setSetting.run(key, JSON.stringify(value ?? null)),

    /** Returns the new post, or undefined when this message was already stored. */
    addPost(p) {
      db.exec('BEGIN')
      try {
        const { changes, lastInsertRowid } = sql.addPost.run(
          p.messageId, p.message ?? null, p.sender ?? null, p.caption, p.hash, p.createdAt, p.publishAt ?? null,
          p.publishAt ? 'scheduled' : 'queued')
        if (changes) for (const t of TARGETS) sql.addResult.run(lastInsertRowid, t)
        db.exec('COMMIT')
        return changes ? withResults(sql.post.get(lastInsertRowid)) : undefined
      } catch (err) {
        db.exec('ROLLBACK')
        throw err
      }
    },
    getPost: id => withResults(sql.post.get(id)),
    hasMessage: id => Boolean(sql.hasMessage.get(id)),
    isDuplicate: (hash, since) => Boolean(sql.duplicate.get(hash, since)),
    recentPosts: (limit = 30) => sql.recent.all(limit).map(withResults),
    postsByState: state => sql.byState.all(state).map(withResults),
    updatePost: (id, fields) => updatePost(fields, id),
    updateResult: (id, target, fields) => updateResult(fields, id, target),
    close: () => db.close(),
  }
}
