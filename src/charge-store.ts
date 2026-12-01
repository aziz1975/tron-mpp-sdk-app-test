import { closeSync, mkdirSync, openSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { Store } from 'mppx'

/** Atomic even when two CLI processes use the same local database. */
export function chargeStore(path: string): Store.AtomicStore & { close(): void } {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  closeSync(openSync(path, 'a', 0o600))
  const db = new DatabaseSync(path)
  db.exec('PRAGMA busy_timeout = 5000')
  db.exec('CREATE TABLE IF NOT EXISTS journal (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
  const select = db.prepare('SELECT value FROM journal WHERE key = ?')
  const write = db.prepare('INSERT INTO journal VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
  const remove = db.prepare('DELETE FROM journal WHERE key = ?')
  const read = (key: string) => {
    const row = select.get(key)
    return row ? JSON.parse(String(row.value)) : null
  }
  const update: Store.Update = async (key, change) => {
    db.exec('BEGIN IMMEDIATE')
    try {
      const next = change(read(key))
      if (next.op === 'set') write.run(key, JSON.stringify(next.value))
      if (next.op === 'delete') remove.run(key)
      db.exec('COMMIT')
      return next.result
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
  return { get: async key => read(key), update, close: () => db.close(),
    put: async (key, value) => { write.run(key, JSON.stringify(value)) },
    delete: async key => { remove.run(key) } }
}

export function validOrderId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value)
}
