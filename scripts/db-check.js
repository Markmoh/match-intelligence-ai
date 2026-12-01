import 'dotenv/config';
import { checkDatabase, closePool } from '../src/database/pool.js';

try {
  const result = await checkDatabase();
  console.log(JSON.stringify({ ok: result.ok, database: result.database, databaseTime: result.database_time, version: result.version }, null, 2));
} catch (error) {
  console.error(JSON.stringify({ ok: false, code: error.code || 'DATABASE_CONNECTION_FAILED', error: error.message }, null, 2));
  process.exitCode = 1;
} finally {
  await closePool();
}
