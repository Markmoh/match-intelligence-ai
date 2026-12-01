
import { getPool, closePool } from '../src/database/pool.js';

const db = await getPool();

try {
  const result = await db.query(
    `SELECT
       id,
       predicted_at,
       home_team_name_snapshot,
       away_team_name_snapshot,
       competition_name_snapshot
     FROM predictions
     WHERE LOWER(home_team_name_snapshot) = LOWER($1)
       AND LOWER(away_team_name_snapshot) = LOWER($2)
     ORDER BY predicted_at DESC
     LIMIT 5`,
    ['Brentford', 'Manchester City']
  );

  if (result.rows.length === 0) {
    console.log('NO MATCHING PREDICTION FOUND IN DATABASE.');
    process.exitCode = 1;
  } else {
    console.log('POSTGRESQL PREDICTION RECORD FOUND:');
    console.log(JSON.stringify(result.rows, null, 2));
  }
} catch (error) {
  console.error('DATABASE VERIFICATION FAILED:', error.message);
  process.exitCode = 1;
} finally {
  await closePool();
}
