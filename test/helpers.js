import { randomBytes } from 'node:crypto'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'
import { openDb } from '../src/db.js'

/** Set TEST_DATABASE_URL to run the tests against Postgres instead of SQLite files. */
export const { TEST_DATABASE_URL } = process.env

/** A new, empty place to store data. Opening the same place twice gives the same data. */
export async function newPlace() {
  if (!TEST_DATABASE_URL) return { dataDir: await mkdtemp(join(tmpdir(), 'post-once-')) }
  const name = `test_${randomBytes(6).toString('hex')}`
  const client = new pg.Client(TEST_DATABASE_URL)
  await client.connect()
  await client.query(`CREATE DATABASE ${name}`)
  await client.end()
  const url = new URL(TEST_DATABASE_URL)
  url.pathname = `/${name}`
  return { url: url.href }
}

export const newDb = async () => openDb(await newPlace())
