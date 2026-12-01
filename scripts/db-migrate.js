import 'dotenv/config';
import { getPool, closePool } from '../src/database/pool.js';
import { runMigrations } from '../src/database/migrate.js';

try {
  const result = await runMigrations(await getPool());
  console.log(JSON.stringify(result, null, 2));
} catch (error) {
  console.error('Database migration failed:', error.message);
  process.exitCode = 1;
} finally {
  await closePool();
}
