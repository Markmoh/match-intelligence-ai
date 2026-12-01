
import { getPool, closePool } from '../src/database/pool.js';

const MATCH_LIMIT = 30;
const COLLECTOR_WINDOW_DAYS = 7;

let client;

try {
  const db = await getPool();
  client = await db.connect();

  // This audit is strictly read-only.
  await client.query('BEGIN READ ONLY');

  const result = await client.query(
    `SELECT
       f.id AS fixture_id,
       f.competition_id,
       f.season_id,
       f.kickoff_at,
       f.status AS fixture_status,
       ht.name AS home_team,
       at.name AS away_team,
       COALESCE(o.home_score, f.home_score) AS final_home_score,
       COALESCE(o.away_score, f.away_score) AS final_away_score,
       o.status AS outcome_status,
       pr.code AS provider_code,
       f.provider_fixture_id,

       COALESCE(p.prediction_count, 0)::int
         AS prediction_count,

       COALESCE(p.pregame_prediction_count, 0)::int
         AS pregame_prediction_count,

       p.latest_pregame_prediction_id,
       p.latest_pregame_prediction_at,

       (o.fixture_id IS NOT NULL) AS has_recorded_outcome,

       CASE
         WHEN COALESCE(o.home_score, f.home_score) IS NOT NULL
          AND COALESCE(o.away_score, f.away_score) IS NOT NULL
         THEN TRUE
         ELSE FALSE
       END AS has_final_score

     FROM fixtures f

     JOIN teams ht ON ht.id = f.home_team_id
     JOIN teams at ON at.id = f.away_team_id

     LEFT JOIN providers pr ON pr.id = f.provider_id

     LEFT JOIN LATERAL (
       SELECT
         mo.fixture_id,
         mo.home_score,
         mo.away_score,
         mo.status
       FROM match_outcomes mo
       WHERE mo.fixture_id = f.id
       ORDER BY mo.confirmed_at DESC NULLS LAST, mo.id DESC
       LIMIT 1
     ) o ON TRUE

     LEFT JOIN LATERAL (
       SELECT
         COUNT(*) AS prediction_count,

         COUNT(*) FILTER (
           WHERE pred.is_pregame = TRUE
             AND pred.predicted_at <
                 COALESCE(pred.kickoff_at_snapshot, f.kickoff_at)
         ) AS pregame_prediction_count,

         MAX(pred.id) FILTER (
           WHERE pred.is_pregame = TRUE
             AND pred.predicted_at <
                 COALESCE(pred.kickoff_at_snapshot, f.kickoff_at)
         ) AS latest_pregame_prediction_id,

         MAX(pred.predicted_at) FILTER (
           WHERE pred.is_pregame = TRUE
             AND pred.predicted_at <
                 COALESCE(pred.kickoff_at_snapshot, f.kickoff_at)
         ) AS latest_pregame_prediction_at

       FROM predictions pred
       WHERE pred.fixture_id = f.id
     ) p ON TRUE

     WHERE
       LOWER(COALESCE(f.status, '')) IN (
         'finished',
         'final',
         'ft',
         'completed',
         'complete'
       )
       OR EXISTS (
         SELECT 1
         FROM match_outcomes mo
         WHERE mo.fixture_id = f.id
       )

     ORDER BY f.kickoff_at DESC, f.id DESC
     LIMIT $1`,
    [MATCH_LIMIT]
  );

  await client.query('ROLLBACK');

  const matches = result.rows.map((match) => {
    const hasPrediction = match.pregame_prediction_count > 0;
    const hasProviderId = match.provider_fixture_id !== null;
    const isHighlightly =
      String(match.provider_code || '').toLowerCase() === 'highlightly';

    const kickoff = new Date(match.kickoff_at);
    const hoursSinceKickoff =
      (Date.now() - kickoff.getTime()) / (1000 * 60 * 60);

    let collectionAssessment;

    if (!isHighlightly) {
      collectionAssessment = 'NOT_HIGHLIGHTLY_PROVIDER';
    } else if (!hasProviderId) {
      collectionAssessment = 'MISSING_PROVIDER_FIXTURE_ID';
    } else if (!hasPrediction) {
      collectionAssessment = 'NO_SAVED_PREGAME_PREDICTION';
    } else if (match.has_recorded_outcome) {
      collectionAssessment = 'OUTCOME_ALREADY_RECORDED';
    } else if (hoursSinceKickoff < 2) {
      collectionAssessment = 'TOO_RECENT';
    } else if (hoursSinceKickoff > COLLECTOR_WINDOW_DAYS * 24) {
      collectionAssessment = 'OUTSIDE_COLLECTOR_WINDOW';
    } else {
      collectionAssessment = 'ELIGIBLE_FOR_COLLECTION';
    }

    return {
      ...match,
      collection_assessment: collectionAssessment
    };
  });

  const summary = {
    completed_matches_found: matches.length,
    requested_match_limit: MATCH_LIMIT,

    matches_with_final_scores:
      matches.filter((m) => m.has_final_score).length,

    highlightly_matches:
      matches.filter((m) =>
        String(m.provider_code || '').toLowerCase() === 'highlightly'
      ).length,

    matches_with_highlightly_ids:
      matches.filter((m) =>
        String(m.provider_code || '').toLowerCase() === 'highlightly'
        && m.provider_fixture_id !== null
      ).length,

    matches_with_saved_predictions:
      matches.filter((m) => m.prediction_count > 0).length,

    matches_with_saved_pregame_predictions:
      matches.filter((m) => m.pregame_prediction_count > 0).length,

    matches_with_recorded_outcomes:
      matches.filter((m) => m.has_recorded_outcome).length,

    historical_replay_candidates:
      matches.filter((m) =>
        m.has_final_score && m.pregame_prediction_count > 0
      ).length,

    currently_collector_eligible:
      matches.filter((m) =>
        m.collection_assessment === 'ELIGIBLE_FOR_COLLECTION'
      ).length
  };

  console.log('PHASE 5 LAST 30 COMPLETED MATCHES AUDIT PASSED');

  console.log(JSON.stringify({
    auditMode: 'READ_ONLY',
    scope: 'LAST_30_COMPLETED_MATCHES_ALL_COMPETITIONS',
    generatedAt: new Date().toISOString(),
    summary,
    matches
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
