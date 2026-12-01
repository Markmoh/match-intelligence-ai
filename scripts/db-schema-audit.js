
import { getPool, closePool } from '../src/database/pool.js';

try {
  const db = await getPool();

  const tables = [
    'fixtures',
    'match_outcomes',
    'provider_entities',
    'predictions',
    'prediction_evaluations'
  ];

  const result = await db.query(
    `SELECT table_name, column_name, data_type
     FROM information_schema.columns
     WHERE table_schema = 'public'
       AND table_name = ANY($1::text[])
     ORDER BY table_name, ordinal_position`,
    [tables]
  );

  const migrations = await db.query(
    `SELECT filename, applied_at
     FROM schema_migrations
     ORDER BY filename`
  );

  console.log('=== LIVE DATABASE COLUMNS ===');
  console.log(JSON.stringify(result.rows, null, 2));

  console.log('=== APPLIED MIGRATIONS ===');
  console.log(JSON.stringify(migrations.rows, null, 2));

  console.log('SCHEMA AUDIT COMPLETED.');
} catch (error) {
  console.error('SCHEMA AUDIT FAILED:', error.message);
  process.exitCode = 1;
} finally {
  await closePool();
}
