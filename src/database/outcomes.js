
import { getPool } from './pool.js';

export async function saveMatchOutcome({
  fixtureId,
  homeScore,
  awayScore,
  status = 'final',
  sourcePayloadId = null
}) {
  if (!fixtureId) {
    throw new Error('fixtureId is required.');
  }

  if (
    !Number.isInteger(homeScore) ||
    !Number.isInteger(awayScore) ||
    homeScore < 0 ||
    awayScore < 0
  ) {
    throw new Error('Valid non-negative scores are required.');
  }

  if (status !== 'final') {
    throw new Error('Only confirmed final results can be stored.');
  }

  const db = await getPool();

  const client = await db.connect();

  try {
    await client.query('BEGIN');

    const fixture = await client.query(
      `SELECT id FROM fixtures WHERE id = $1 FOR UPDATE`,
      [fixtureId]
    );

    if (!fixture.rows.length) {
      throw new Error(`Fixture ${fixtureId} was not found.`);
    }

    const result = await client.query(
      `INSERT INTO match_outcomes (
         fixture_id,
         home_score,
         away_score,
         status,
         source_payload_id,
         confirmed_at
       )
       VALUES ($1, $2, $3, $4, $5, NOW())
       ON CONFLICT (fixture_id)
       DO UPDATE SET
         home_score = EXCLUDED.home_score,
         away_score = EXCLUDED.away_score,
         status = EXCLUDED.status,
         source_payload_id = EXCLUDED.source_payload_id,
         confirmed_at = NOW()
       RETURNING *`,
      [fixtureId, homeScore, awayScore, status, sourcePayloadId]
    );

    await client.query(
      `UPDATE fixtures
       SET home_score = $2,
           away_score = $3,
           status = 'finished',
           updated_at = NOW()
       WHERE id = $1`,
      [fixtureId, homeScore, awayScore]
    );

    await client.query('COMMIT');

    return result.rows[0];
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
