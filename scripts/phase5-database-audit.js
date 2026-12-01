
import { getPool, closePool } from '../src/database/pool.js';

const DAYS_TO_INSPECT = 30;
const COLLECTOR_WINDOW_DAYS = 7;

let client;

try {
  const db = await getPool();
  client = await db.connect();

  // Enforce read-only access for this entire audit transaction.
  await client.query('BEGIN READ ONLY');

  const summary = await client.query(
    `WITH recent AS (
       SELECT
         f.id,
         f.kickoff_at,
         f.provider_fixture_id,
         pr.code AS provider_code,
         EXISTS (
           SELECT 1
           FROM predictions p
           WHERE p.fixture_id = f.id
             AND p.is_pregame = TRUE
             AND p.predicted_at <
                 COALESCE(p.kickoff_at_snapshot, f.kickoff_at)
         ) AS has_pregame_prediction,
         EXISTS (
           SELECT 1
           FROM match_outcomes o
           WHERE o.fixture_id = f.id
         ) AS has_outcome
       FROM fixtures f
       LEFT JOIN providers pr ON pr.id = f.provider_id
       WHERE f.kickoff_at >= NOW() -
             ($1::int * INTERVAL '1 day')
         AND f.kickoff_at < NOW()
     )
     SELECT
       COUNT(*)::int AS recent_fixtures,
       COUNT(*) FILTER (
         WHERE LOWER(COALESCE(provider_code, '')) = 'highlightly'
       )::int AS highlightly_fixtures,
       COUNT(*) FILTER (
         WHERE LOWER(COALESCE(provider_code, '')) = 'highlightly'
           AND provider_fixture_id IS NOT NULL
       )::int AS fixtures_with_highlightly_id,
       COUNT(*) FILTER (
         WHERE has_pregame_prediction
       )::int AS fixtures_with_pregame_prediction,
       COUNT(*) FILTER (
         WHERE has_outcome
       )::int AS fixtures_with_recorded_outcome,
       COUNT(*) FILTER (
         WHERE LOWER(COALESCE(provider_code, '')) = 'highlightly'
           AND provider_fixture_id IS NOT NULL
           AND has_pregame_prediction
           AND NOT has_outcome
           AND kickoff_at <= NOW() - INTERVAL '2 hours'
           AND kickoff_at >= NOW() -
               ($2::int * INTERVAL '1 day')
       )::int AS currently_collector_eligible
     FROM recent`,
    [DAYS_TO_INSPECT, COLLECTOR_WINDOW_DAYS]
  );

  const fixtures = await client.query(
    `SELECT
       f.id AS fixture_id,
       f.kickoff_at,
       f.status AS fixture_status,
       ht.name AS home_team,
       at.name AS away_team,
       f.home_score,
       f.away_score,
       pr.code AS provider_code,
       f.provider_fixture_id,
       COALESCE(p.prediction_count, 0)::int AS prediction_count,
       COALESCE(p.pregame_prediction_count, 0)::int
         AS pregame_prediction_count,
       p.latest_pregame_prediction,
       (o.fixture_id IS NOT NULL) AS has_recorded_outcome,
       CASE
         WHEN LOWER(COALESCE(pr.code, '')) <> 'highlightly'
           THEN 'NOT_HIGHLIGHTLY_PROVIDER'
         WHEN f.provider_fixture_id IS NULL
           THEN 'MISSING_PROVIDER_FIXTURE_ID'
         WHEN COALESCE(p.pregame_prediction_count, 0) = 0
           THEN 'NO_SAVED_PREGAME_PREDICTION'
         WHEN o.fixture_id IS NOT NULL
           THEN 'OUTCOME_ALREADY_RECORDED'
         WHEN f.kickoff_at > NOW() - INTERVAL '2 hours'
           THEN 'TOO_RECENT_OR_UPCOMING'
         WHEN f.kickoff_at < NOW() -
              ($1::int * INTERVAL '1 day')
           THEN 'OUTSIDE_COLLECTOR_WINDOW'
         ELSE 'ELIGIBLE_FOR_COLLECTION'
       END AS collection_assessment
     FROM fixtures f
     JOIN teams ht ON ht.id = f.home_team_id
     JOIN teams at ON at.id = f.away_team_id
     LEFT JOIN providers pr ON pr.id = f.provider_id
     LEFT JOIN match_outcomes o ON o.fixture_id = f.id
     LEFT JOIN LATERAL (
       SELECT
         COUNT(*) AS prediction_count,
         COUNT(*) FILTER (
           WHERE p.is_pregame = TRUE
             AND p.predicted_at <
                 COALESCE(p.kickoff_at_snapshot, f.kickoff_at)
         ) AS pregame_prediction_count,
         MAX(p.predicted_at) FILTER (
           WHERE p.is_pregame = TRUE
             AND p.predicted_at <
                 COALESCE(p.kickoff_at_snapshot, f.kickoff_at)
         ) AS latest_pregame_prediction
       FROM predictions p
       WHERE p.fixture_id = f.id
     ) p ON TRUE
     WHERE f.kickoff_at >= NOW() -
           ($1::int * INTERVAL '1 day')
       AND f.kickoff_at < NOW()
     ORDER BY f.kickoff_at DESC, f.id DESC`,
    [DAYS_TO_INSPECT, COLLECTOR_WINDOW_DAYS]
  );

  const unlinked = await client.query(
    `SELECT
       p.id AS prediction_id,
       p.predicted_at,
       p.kickoff_at_snapshot,
       p.home_team_name_snapshot,
       p.away_team_name_snapshot,
       p.competition_name_snapshot
     FROM predictions p
     WHERE p.fixture_id IS NULL
       AND p.is_pregame = TRUE
       AND p.predicted_at >= NOW() -
           ($1::int * INTERVAL '1 day')
     ORDER BY p.predicted_at DESC`,
    [DAYS_TO_INSPECT]
  );

  await client.query('ROLLBACK');

  console.log('PHASE 5 DATABASE AUDIT COMPLETED');
  console.log(JSON.stringify({
    auditMode: 'READ_ONLY',
    inspectionWindowDays: DAYS_TO_INSPECT,
    collectorWindowDays: COLLECTOR_WINDOW_DAYS,
    generatedAt: new Date().toISOString(),
    summary: summary.rows[0],
    recentFixtures: fixtures.rows,
    unlinkedPregamePredictions: unlinked.rows
  }, null, 2));

} catch (error) {
  if (client) {
    try {
      await client.query('ROLLBACK');
    } catch {}
  }

  console.error('PHASE 5 DATABASE AUDIT FAILED');
  console.error(error.message);
  process.exitCode = 1;

} finally {
  if (client) client.release();
  await closePool();
}
