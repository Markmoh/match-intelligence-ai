
import { getPool, closePool } from '../src/database/pool.js';

try {
  const db = await getPool();

  const result = await db.query(
    `SELECT
       p.id AS prediction_id,
       p.home_team_name_snapshot,
       p.away_team_name_snapshot,
       p.fixture_id,
       f.provider_fixture_id,
       f.status,
       f.kickoff_at
     FROM predictions p
     LEFT JOIN fixtures f ON f.id = p.fixture_id
     WHERE p.id = 1`
  );

  console.log(JSON.stringify(result.rows, null, 2));

  if (!result.rows.length || !result.rows[0].fixture_id) {
    throw new Error('Prediction is not linked to a canonical fixture.');
  }

  console.log('SUCCESS: PREDICTION LINK VERIFIED.');
} catch (error) {
  console.error('VERIFICATION FAILED:', error.message);
  process.exitCode = 1;
} finally {
  await closePool();
}
