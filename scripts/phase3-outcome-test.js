
import assert from 'node:assert/strict';
import { getPool, closePool } from '../src/database/pool.js';
import { saveFixture } from '../src/database/fixtures.js';
import { saveMatchOutcome } from '../src/database/outcomes.js';

let fixture;
let homeTeamId;
let awayTeamId;
let competitionId;

try {
  const db = await getPool();
  const unique = `phase3-${Date.now()}`;

  fixture = await saveFixture({
    providerId: 'phase3-test',
    providerName: 'Phase 3 Integration Test',
    providerFixtureId: unique,
    competitionName: unique,
    homeTeamName: `${unique} Home`,
    awayTeamName: `${unique} Away`,
    status: 'scheduled'
  });

  const details = await db.query(
    `SELECT competition_id, home_team_id, away_team_id
     FROM fixtures WHERE id = $1`,
    [fixture.id]
  );

  assert.equal(details.rows.length, 1);

  competitionId = details.rows[0].competition_id;
  homeTeamId = details.rows[0].home_team_id;
  awayTeamId = details.rows[0].away_team_id;

  await saveMatchOutcome({
    fixtureId: fixture.id,
    homeScore: 2,
    awayScore: 1
  });

  // A later scheduled update must not downgrade a finished fixture.
  await saveFixture({
    providerId: 'phase3-test',
    providerName: 'Phase 3 Integration Test',
    providerFixtureId: unique,
    competitionName: unique,
    homeTeamName: `${unique} Home`,
    awayTeamName: `${unique} Away`,
    status: 'scheduled'
  });

  const verified = await db.query(
    `SELECT f.status, f.home_score, f.away_score,
            o.status AS outcome_status,
            o.home_score AS outcome_home_score,
            o.away_score AS outcome_away_score
     FROM fixtures f
     JOIN match_outcomes o ON o.fixture_id = f.id
     WHERE f.id = $1`,
    [fixture.id]
  );

  assert.equal(verified.rows.length, 1);
  assert.equal(verified.rows[0].status, 'finished');
  assert.equal(Number(verified.rows[0].home_score), 2);
  assert.equal(Number(verified.rows[0].away_score), 1);
  assert.equal(verified.rows[0].outcome_status, 'final');
  assert.equal(Number(verified.rows[0].outcome_home_score), 2);
  assert.equal(Number(verified.rows[0].outcome_away_score), 1);

  console.log('PHASE 3 OUTCOME TEST PASSED');
  console.log(JSON.stringify({
    fixtureId: fixture.id,
    finalScore: '2-1',
    fixtureStatus: verified.rows[0].status,
    outcomeStatus: verified.rows[0].outcome_status,
    finishedStatusPreserved: true
  }, null, 2));
} catch (error) {
  console.error('PHASE 3 OUTCOME TEST FAILED:', error);
  process.exitCode = 1;
} finally {
  if (fixture) {
    const db = await getPool();
    const client = await db.connect();

    try {
      await client.query('BEGIN');

      await client.query(
        'DELETE FROM match_outcomes WHERE fixture_id = $1',
        [fixture.id]
      );

      await client.query(
        `DELETE FROM provider_entities
         WHERE entity_type = 'fixture' AND canonical_id = $1`,
        [fixture.id]
      );

      await client.query(
        'DELETE FROM fixtures WHERE id = $1',
        [fixture.id]
      );

      await client.query(
        `DELETE FROM teams
         WHERE id = ANY($1::bigint[])
           AND NOT EXISTS (
             SELECT 1 FROM fixtures
             WHERE home_team_id = teams.id OR away_team_id = teams.id
           )`,
        [[homeTeamId, awayTeamId].filter(Boolean)]
      );

      if (competitionId) {
        await client.query(
          `DELETE FROM competitions
           WHERE id = $1
             AND NOT EXISTS (
               SELECT 1 FROM fixtures
               WHERE competition_id = $1
             )
             AND NOT EXISTS (
               SELECT 1 FROM seasons
               WHERE competition_id = $1
             )`,
          [competitionId]
        );
      }

      await client.query('COMMIT');
    } catch (cleanupError) {
      await client.query('ROLLBACK');
      console.error('TEST CLEANUP FAILED:', cleanupError);
      process.exitCode = 1;
    } finally {
      client.release();
    }
  }

  await closePool();
}
