
import assert from 'node:assert/strict';

import { getPool, closePool } from '../src/database/pool.js';
import { saveFixture } from '../src/database/fixtures.js';

import {
  collectFinishedResults,
  isFinishedMatch,
  parseFinalScore,
  normalizeTeamName
} from '../src/database/result-collector.js';

import { runBacktesting } from '../src/database/backtesting.js';

let fixtureId;
let predictionId;
let teamIds = [];
let competitionId;
let providerId;

try {
  // Pure validation tests.
  assert.equal(
    isFinishedMatch({
      state: { description: 'Finished' }
    }),
    true
  );

  assert.equal(
    isFinishedMatch({
      state: { description: 'Finished after extra time' }
    }),
    true
  );

  assert.equal(
    isFinishedMatch({
      state: { description: 'Half time' }
    }),
    false
  );

  assert.deepEqual(
    parseFinalScore({
      state: {
        score: { current: '2 - 1' }
      }
    }),
    { home: 2, away: 1 }
  );

  assert.equal(
    parseFinalScore({
      state: { score: { current: null } }
    }),
    null
  );

  assert.equal(
    normalizeTeamName('Manchester City FC'),
    'manchester city'
  );

  const db = await getPool();

  const unique = `phase5-${Date.now()}`;

  const kickoff = new Date(Date.now() - 3 * 60 * 60 * 1000);

  const predictedAt = new Date(
    kickoff.getTime() - 60 * 60 * 1000
  );

  const fixture = await saveFixture({
    providerId: 'phase5-test',
    providerName: 'Phase 5 Integration Test',
    providerFixtureId: unique,
    competitionName: unique,
    homeTeamName: `${unique} Home`,
    awayTeamName: `${unique} Away`,
    kickoffAt: kickoff.toISOString(),
    status: 'scheduled'
  });

  fixtureId = fixture.id;
  providerId = fixture.provider_id;

  const details = await db.query(
    `SELECT competition_id, home_team_id, away_team_id
     FROM fixtures
     WHERE id = $1`,
    [fixtureId]
  );

  competitionId = details.rows[0].competition_id;

  teamIds = [
    details.rows[0].home_team_id,
    details.rows[0].away_team_id
  ];

  const model = await db.query(
    `SELECT id
     FROM model_versions
     WHERE code = 'evidence-first-poisson-v3'
     LIMIT 1`
  );

  assert.equal(model.rowCount, 1);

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
       $1,$2,$3,$4,$5,$6,$7,$8,
       '{}'::jsonb,'{}'::jsonb,'{}'::jsonb,TRUE
     )
     RETURNING id`,
    [
      fixtureId,
      model.rows[0].id,
      providerId,
      predictedAt.toISOString(),
      kickoff.toISOString(),
      `${unique} Home`,
      `${unique} Away`,
      unique
    ]
  );

  predictionId = prediction.rows[0].id;

  const markets = [
    ['1X2', 'Home', 0.60],
    ['1X2', 'Draw', 0.25],
    ['1X2', 'Away', 0.15]
  ];

  for (const [code, selection, probability] of markets) {
    await db.query(
      `INSERT INTO prediction_markets (
         prediction_id,
         market_code,
         selection,
         probability
       )
       VALUES ($1,$2,$3,$4)`,
      [predictionId, code, selection, probability]
    );
  }

  const mockFetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      data: [
        {
          id: unique,
          date: kickoff.toISOString(),
          homeTeam: { name: `${unique} Home` },
          awayTeam: { name: `${unique} Away` },
          state: {
            description: 'Finished',
            score: { current: '2 - 1' }
          }
        }
      ],
      pagination: {
        totalCount: 1,
        offset: 0,
        limit: 100
      }
    })
  });

  const collection = await collectFinishedResults({
    db,
    apiKey: 'phase5-test-key',
    fetchImpl: mockFetch,
    now: new Date(),
    daysBack: 7,
maxDates: 8,
providerCode: 'phase5-test'
  });

  assert.equal(collection.resultsStored, 1);
  assert.equal(collection.providerRequests, 1);

  const outcome = await db.query(
    `SELECT
       o.home_score,
       o.away_score,
       o.status,
       o.source_payload_id,
       pp.id AS payload_id
     FROM match_outcomes o
     LEFT JOIN provider_payloads pp
       ON pp.id = o.source_payload_id
     WHERE o.fixture_id = $1`,
    [fixtureId]
  );

  assert.equal(outcome.rowCount, 1);
  assert.equal(Number(outcome.rows[0].home_score), 2);
  assert.equal(Number(outcome.rows[0].away_score), 1);
  assert.equal(outcome.rows[0].status, 'final');
  assert.ok(outcome.rows[0].payload_id);

  const evaluationRun = await runBacktesting();

  const evaluation = await db.query(
    `SELECT *
     FROM prediction_evaluations
     WHERE prediction_id = $1`,
    [predictionId]
  );

  assert.equal(evaluation.rowCount, 1);
  assert.equal(evaluation.rows[0].actual_outcome, 'Home');
  assert.equal(evaluation.rows[0].predicted_outcome, 'Home');
  assert.equal(evaluation.rows[0].outcome_correct, true);

  assert.ok(
    Math.abs(
      Number(evaluation.rows[0].brier_score) - 0.245
    ) < 0.000001
  );

  const marketCount = await db.query(
    `SELECT COUNT(*)::int AS count
     FROM prediction_market_evaluations
     WHERE prediction_id = $1`,
    [predictionId]
  );

  assert.equal(marketCount.rows[0].count, 3);

  // A second collection must not store the same outcome again.
  const repeated = await collectFinishedResults({
    db,
    apiKey: 'phase5-test-key',
    fetchImpl: mockFetch,
    now: new Date(),
    daysBack: 7,
maxDates: 8,
providerCode: 'phase5-test'
  });

  assert.equal(repeated.resultsStored, 0);

  await runBacktesting();

  const finalCount = await db.query(
    `SELECT COUNT(*)::int AS count
     FROM prediction_evaluations
     WHERE prediction_id = $1`,
    [predictionId]
  );

  assert.equal(finalCount.rows[0].count, 1);

  console.log('PHASE 5 INTEGRATION TEST PASSED');

  console.log(JSON.stringify({
    fixtureId,
    predictionId,
    finalScore: '2-1',
    actualOutcome: 'Home',
    predictedOutcome: 'Home',
    outcomeCorrect: true,
    expectedBrierScore: 0.245,
    providerPayloadStored: true,
    marketsEvaluated: 3,
    repeatedCollectionDoesNotDuplicate: true,
    evaluationRun
  }, null, 2));

} catch (error) {
  console.error('PHASE 5 TEST FAILED:', error);
  process.exitCode = 1;

} finally {
  try {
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
          'DELETE FROM provider_payloads WHERE fixture_id = $1',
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
             AND code = 'phase5-test'
             AND NOT EXISTS (
               SELECT 1 FROM fixtures WHERE provider_id = $1
             )
             AND NOT EXISTS (
               SELECT 1 FROM provider_entities WHERE provider_id = $1
             )
             AND NOT EXISTS (
               SELECT 1 FROM provider_payloads WHERE provider_id = $1
             )`,
          [providerId]
        );
      }

      await client.query('COMMIT');

    } catch (cleanupError) {
      await client.query('ROLLBACK');
      console.error('PHASE 5 CLEANUP FAILED:', cleanupError);
      process.exitCode = 1;

    } finally {
      client.release();
    }

  } catch (cleanupError) {
    console.error('PHASE 5 DATABASE CLEANUP ERROR:', cleanupError);
    process.exitCode = 1;
  }

  await closePool();
}
