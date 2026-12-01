
import assert from 'node:assert/strict';
import { getPool, closePool } from '../src/database/pool.js';
import { saveFixture } from '../src/database/fixtures.js';
import { saveMatchOutcome } from '../src/database/outcomes.js';
import { runBacktesting } from '../src/database/backtesting.js';

let fixtureId;
let predictionId;
let teamIds = [];
let competitionId;
let providerId;

try {
  const db = await getPool();
  const unique = `phase4-${Date.now()}`;

  const fixture = await saveFixture({
    providerId: 'phase4-test',
    providerName: 'Phase 4 Integration Test',
    providerFixtureId: unique,
    competitionName: unique,
    homeTeamName: `${unique} Home`,
    awayTeamName: `${unique} Away`,
    kickoffAt: new Date(Date.now() + 86400000).toISOString(),
    status: 'scheduled'
  });

  fixtureId = fixture.id;
  providerId = fixture.provider_id;

  const details = await db.query(
    `SELECT competition_id, home_team_id, away_team_id
     FROM fixtures WHERE id = $1`,
    [fixtureId]
  );

  competitionId = details.rows[0].competition_id;
  teamIds = [
    details.rows[0].home_team_id,
    details.rows[0].away_team_id
  ];

  const model = await db.query(
    `SELECT id FROM model_versions
     WHERE code = 'evidence-first-poisson-v3'
     LIMIT 1`
  );

  assert.equal(model.rows.length, 1);

  const prediction = await db.query(
    `INSERT INTO predictions (
       fixture_id,
       model_version_id,
       provider_id,
       predicted_at,
       kickoff_at_snapshot,
       home_team_name_snapshot,
       away_team_name_snapshot,
       competition_name_snapshot,
       input_snapshot,
       output_snapshot,
       evidence_snapshot,
       is_pregame
     )
     VALUES (
       $1,$2,$3,NOW(),$4,$5,$6,$7,
       '{}'::jsonb,'{}'::jsonb,'{}'::jsonb,TRUE
     )
     RETURNING id`,
    [
      fixtureId,
      model.rows[0].id,
      providerId,
      new Date(Date.now() + 86400000).toISOString(),
      `${unique} Home`,
      `${unique} Away`,
      unique
    ]
  );

  predictionId = prediction.rows[0].id;

  const markets = [
    ['1X2', 'Home', 0.60],
    ['1X2', 'Draw', 0.25],
    ['1X2', 'Away', 0.15],
    ['BTTS', 'Yes', 0.70],
    ['BTTS', 'No', 0.30],
    ['TOTAL_2.5', 'Over', 0.75],
    ['TOTAL_2.5', 'Under', 0.25]
  ];

  for (const [code, selection, probability] of markets) {
    await db.query(
      `INSERT INTO prediction_markets (
         prediction_id, market_code, selection, probability
       )
       VALUES ($1,$2,$3,$4)`,
      [predictionId, code, selection, probability]
    );
  }

  // Known result: home wins 2-1, BTTS yes, over 2.5.
  await saveMatchOutcome({
    fixtureId,
    homeScore: 2,
    awayScore: 1
  });

  const run = await runBacktesting();

  assert.ok(run.evaluatedPredictions >= 1);

  const evaluation = await db.query(
    `SELECT * FROM prediction_evaluations
     WHERE prediction_id = $1`,
    [predictionId]
  );

  assert.equal(evaluation.rows.length, 1);
  assert.equal(evaluation.rows[0].actual_outcome, 'Home');
  assert.equal(evaluation.rows[0].predicted_outcome, 'Home');
  assert.equal(evaluation.rows[0].outcome_correct, true);

  // Multiclass Brier score:
  // (0.60-1)^2 + (0.25-0)^2 + (0.15-0)^2 = 0.2225
  assert.ok(
    Math.abs(Number(evaluation.rows[0].brier_score) - 0.2225) < 0.000001
  );

  const marketEvaluations = await db.query(
    `SELECT COUNT(*)::int AS count
     FROM prediction_market_evaluations
     WHERE prediction_id = $1`,
    [predictionId]
  );

  assert.equal(marketEvaluations.rows[0].count, 7);

  // Idempotency: running it again must not duplicate records.
  await runBacktesting();

  const repeated = await db.query(
    `SELECT
       (SELECT COUNT(*) FROM prediction_evaluations
        WHERE prediction_id = $1)::int AS predictions,
       (SELECT COUNT(*) FROM prediction_market_evaluations
        WHERE prediction_id = $1)::int AS markets`,
    [predictionId]
  );

  assert.equal(repeated.rows[0].predictions, 1);
  assert.equal(repeated.rows[0].markets, 7);

  console.log('PHASE 4 BACKTESTING TEST PASSED');
  console.log(JSON.stringify({
    fixtureId,
    predictionId,
    actualOutcome: 'Home',
    predictedOutcome: 'Home',
    outcomeCorrect: true,
    expectedBrierScore: 0.2225,
    marketEvaluations: 7,
    repeatRunDoesNotDuplicate: true
  }, null, 2));

} catch (error) {
  console.error('PHASE 4 TEST FAILED:', error);
  process.exitCode = 1;
} finally {
  if (predictionId || fixtureId) {
    const db = await getPool();
    const client = await db.connect();

    try {
      await client.query('BEGIN');

      if (predictionId) {
        await client.query(
          'DELETE FROM prediction_evaluations WHERE prediction_id = $1',
          [predictionId]
        );

        await client.query(
          'DELETE FROM predictions WHERE id = $1',
          [predictionId]
        );
      }

      if (fixtureId) {
        await client.query(
          'DELETE FROM match_outcomes WHERE fixture_id = $1',
          [fixtureId]
        );

        await client.query(
          `DELETE FROM provider_entities
           WHERE entity_type = 'fixture'
             AND canonical_id = $1`,
          [fixtureId]
        );

        await client.query(
          'DELETE FROM fixtures WHERE id = $1',
          [fixtureId]
        );
      }

      if (teamIds.length) {
        await client.query(
          `DELETE FROM teams
           WHERE id = ANY($1::bigint[])
             AND NOT EXISTS (
               SELECT 1 FROM fixtures
               WHERE home_team_id = teams.id
                  OR away_team_id = teams.id
             )`,
          [teamIds]
        );
      }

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

      if (providerId) {
        await client.query(
          `DELETE FROM providers
           WHERE id = $1
             AND code = 'phase4-test'
             AND NOT EXISTS (
               SELECT 1 FROM fixtures WHERE provider_id = $1
             )
             AND NOT EXISTS (
               SELECT 1 FROM provider_entities WHERE provider_id = $1
             )`,
          [providerId]
        );
      }

      await client.query('COMMIT');
    } catch (cleanupError) {
      await client.query('ROLLBACK');
      console.error('PHASE 4 TEST CLEANUP FAILED:', cleanupError);
      process.exitCode = 1;
    } finally {
      client.release();
    }
  }

  await closePool();
}
