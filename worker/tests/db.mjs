import { DatabaseSync } from 'node:sqlite'
import { readdirSync, readFileSync } from 'node:fs'

export function database() {
  const db = new DatabaseSync(':memory:')
  const dir = new URL('../migrations/', import.meta.url)
  for (const file of readdirSync(dir).filter(name => name.endsWith('.sql')).sort()) {
    db.exec(readFileSync(new URL(file, dir), 'utf8'))
  }
  function prepare(sql, values = []) {
    const stmt = db.prepare(sql)
    return {
      bind: (...args) => prepare(sql, args),
      async first(column) {
        const row = stmt.get(...values)
        if (!row) return null
        return column ? row[column] : { ...row }
      },
      all() {
        return { success: true, results: stmt.all(...values).map(row => ({ ...row })) }
      },
      async run() {
        const { changes, lastInsertRowid } = stmt.run(...values)
        return { success: true, meta: { changes, last_row_id: lastInsertRowid } }
      }
    }
  }
  return {
    prepare,
    async exec(sql) { db.exec(sql) },
    async batch(list) {
      db.exec('BEGIN')
      try {
        const results = []
        for (const stmt of list) results.push(stmt.all())
        db.exec('COMMIT')
        return results
      } catch (e) {
        db.exec('ROLLBACK')
        throw e
      }
    },
    close: () => db.close()
  }
}
