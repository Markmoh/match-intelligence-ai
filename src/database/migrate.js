import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const migrationsDirectory = path.dirname(fileURLToPath(import.meta.url)) + '/migrations';
const LOCK_ID = 7319042026;

export async function runMigrations(pool, directory = migrationsDirectory) {
  const client = await pool.connect();
  const applied = [];
  let lockAcquired = false;

  try {
    await client.query('SELECT pg_advisory_lock($1)', [LOCK_ID]);
    lockAcquired = true;
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      id BIGSERIAL PRIMARY KEY,
      filename TEXT NOT NULL UNIQUE,
      checksum TEXT NOT NULL,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);

    const files = (await readdir(directory)).filter(name => /^\d+_[a-z0-9_-]+\.sql$/i.test(name)).sort();
    for (const filename of files) {
      const sql = await readFile(path.join(directory, filename), 'utf8');
      const checksum = createHash('sha256').update(sql).digest('hex');
      const existing = await client.query('SELECT checksum FROM schema_migrations WHERE filename = $1', [filename]);

      if (existing.rowCount) {
        if (existing.rows[0].checksum !== checksum) {
          throw new Error(`Migration checksum mismatch for ${filename}. Applied migrations must never be edited; create a new migration instead.`);
        }
        continue;
      }

      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (filename, checksum) VALUES ($1, $2)', [filename, checksum]);
        await client.query('COMMIT');
        applied.push(filename);
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }
    }

    return { ok: true, applied, count: applied.length };
  } finally {
    if (lockAcquired) {
      try { await client.query('SELECT pg_advisory_unlock($1)', [LOCK_ID]); } catch {}
    }
    client.release();
  }
}
