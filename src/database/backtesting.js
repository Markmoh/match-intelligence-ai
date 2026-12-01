
import { getPool } from './pool.js';

const EPSILON = 1e-15;

function actualResult(home, away) {
  if (home > away) return 'Home';
  if (home < away) return 'Away';
  return 'Draw';
}

function marketWon(code, selection, home, away) {
  const total = home + away;

  if (code === '1X2') {
    return selection === actualResult(home, away);
  }

  if (code === 'BTTS') {
    const yes = home > 0 && away > 0;
    return selection === 'Yes' ? yes :
      selection === 'No' ? !yes : null;
  }

  const match = /^TOTAL_(\d+(?:\.\d+)?)$/.exec(code);
  if (match) {
    const line = Number(match[1]);
    if (!Number.isFinite(line)) return null;

    return selection === 'Over' ? total > line :
      selection === 'Under' ? total < line : null;
  }

  return null;
}

function scoreProbability(probability, won) {
  const p = Number(probability);
  if (!Number.isFinite(p) || p < 0 || p > 1) return null;

  const actual = won ? 1 : 0;
  const clipped = Math.min(1 - EPSILON, Math.max(EPSILON, p));

  return {
    brier: (p - actual) ** 2,
    logLoss: -(actual * Math.log(clipped) +
      (1 - actual) * Math.log(1 - clipped))
  };
}

export async function runBacktesting() {
  const db = await getPool();
  const client = await db.connect();

  try {
    await client.query('BEGIN');

    const predictions = await client.query(
      `SELECT
         p.id AS prediction_id,
         p.fixture_id,
         p.model_version_id,
         o.home_score,
         o.away_score,
         o.status AS outcome_status
       FROM predictions p
       JOIN fixtures f ON f.id = p.fixture_id
       JOIN match_outcomes o ON o.fixture_id = f.id
       WHERE p.is_pregame = TRUE
         AND p.fixture_id IS NOT NULL
         AND LOWER(o.status) = 'final'
         AND COALESCE(p.kickoff_at_snapshot, f.kickoff_at) IS NOT NULL
         AND p.predicted_at < COALESCE(p.kickoff_at_snapshot, f.kickoff_at)
       ORDER BY p.id`
    );

    let evaluatedPredictions = 0;
    let evaluatedMarkets = 0;
    let skippedMarkets = 0;

    for (const prediction of predictions.rows) {
      const home = Number(prediction.home_score);
      const away = Number(prediction.away_score);
      const actual = actualResult(home, away);

      const marketRows = await client.query(
        `SELECT id, market_code, selection, probability
         FROM prediction_markets
         WHERE prediction_id = $1
         ORDER BY market_code, selection`,
        [prediction.prediction_id]
      );

      const oneXTwo = new Map();

      for (const market of marketRows.rows) {
        if (market.market_code === '1X2') {
          oneXTwo.set(market.selection, Number(market.probability));
        }
      }

      const hasComplete1X2 =
        ['Home', 'Draw', 'Away'].every(x => oneXTwo.has(x));

      let predictedOutcome = null;
      let brierScore = null;
      let outcomeCorrect = false;

      if (hasComplete1X2) {
        const probabilities = ['Home', 'Draw', 'Away']
          .map(selection => ({
            selection,
            probability: oneXTwo.get(selection)
          }));

        const valid = probabilities.every(
          x => Number.isFinite(x.probability) &&
            x.probability >= 0 && x.probability <= 1
        );

        if (valid) {
          predictedOutcome = probabilities.reduce((best, item) =>
            item.probability > best.probability ? item : best
          ).selection;

          outcomeCorrect = predictedOutcome === actual;

          brierScore = probabilities.reduce((sum, item) => {
            const observed = item.selection === actual ? 1 : 0;
            return sum + (item.probability - observed) ** 2;
          }, 0);
        }
      }

      await client.query(
        `INSERT INTO prediction_evaluations (
           prediction_id,
           fixture_id,
           actual_home_score,
           actual_away_score,
           actual_outcome,
           predicted_outcome,
           outcome_correct,
           brier_score,
           evaluated_at
         )
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,NOW())
         ON CONFLICT (prediction_id)
         DO UPDATE SET
           fixture_id = EXCLUDED.fixture_id,
           actual_home_score = EXCLUDED.actual_home_score,
           actual_away_score = EXCLUDED.actual_away_score,
           actual_outcome = EXCLUDED.actual_outcome,
           predicted_outcome = EXCLUDED.predicted_outcome,
           outcome_correct = EXCLUDED.outcome_correct,
           brier_score = EXCLUDED.brier_score,
           evaluated_at = NOW()`,
        [
          prediction.prediction_id,
          prediction.fixture_id,
          home,
          away,
          actual,
          predictedOutcome,
          outcomeCorrect,
          brierScore
        ]
      );

      evaluatedPredictions++;

      for (const market of marketRows.rows) {
        const won = marketWon(
          market.market_code,
          market.selection,
          home,
          away
        );

        if (won === null) {
          skippedMarkets++;
          continue;
        }

        const score = scoreProbability(market.probability, won);

        if (!score) {
          skippedMarkets++;
          continue;
        }

        await client.query(
          `INSERT INTO prediction_market_evaluations (
             prediction_market_id,
             prediction_id,
             fixture_id,
             actual_selection_won,
             selection_correct,
             brier_score,
             log_loss,
             evaluated_at
           )
           VALUES ($1,$2,$3,$4,$4,$5,$6,NOW())
           ON CONFLICT (prediction_market_id)
           DO UPDATE SET
             prediction_id = EXCLUDED.prediction_id,
             fixture_id = EXCLUDED.fixture_id,
             actual_selection_won = EXCLUDED.actual_selection_won,
             selection_correct = EXCLUDED.selection_correct,
             brier_score = EXCLUDED.brier_score,
             log_loss = EXCLUDED.log_loss,
             evaluated_at = NOW()`,
          [
            market.id,
            prediction.prediction_id,
            prediction.fixture_id,
            won,
            score.brier,
            score.logLoss
          ]
        );

        evaluatedMarkets++;
      }
    }

    await client.query('COMMIT');

    return {
      ok: true,
      eligiblePredictions: predictions.rowCount,
      evaluatedPredictions,
      evaluatedMarkets,
      skippedMarkets
    };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export async function getBacktestingSummary() {
  const db = await getPool();

  const overall = await db.query(
    `SELECT
       COUNT(*)::int AS evaluated_predictions,
       COUNT(*) FILTER (WHERE outcome_correct)::int AS correct_predictions,
       ROUND(
         100.0 * COUNT(*) FILTER (WHERE outcome_correct) /
         NULLIF(COUNT(*), 0), 2
       ) AS accuracy_percent,
       ROUND(AVG(brier_score), 6) AS average_brier_score
     FROM prediction_evaluations`
  );

  const models = await db.query(
    `SELECT
       mv.code AS model_code,
       mv.name AS model_name,
       mv.version AS model_version,
       COUNT(*)::int AS evaluated_predictions,
       COUNT(*) FILTER (WHERE pe.outcome_correct)::int AS correct_predictions,
       ROUND(
         100.0 * COUNT(*) FILTER (WHERE pe.outcome_correct) /
         NULLIF(COUNT(*), 0), 2
       ) AS accuracy_percent,
       ROUND(AVG(pe.brier_score), 6) AS average_brier_score
     FROM prediction_evaluations pe
     JOIN predictions p ON p.id = pe.prediction_id
     JOIN model_versions mv ON mv.id = p.model_version_id
     GROUP BY mv.id, mv.code, mv.name, mv.version
     ORDER BY evaluated_predictions DESC`
  );

  const markets = await db.query(
    `SELECT
       pm.market_code,
       pm.selection,
       COUNT(*)::int AS evaluated_selections,
       COUNT(*) FILTER (
         WHERE pme.selection_correct
       )::int AS correct_selections,
       ROUND(
         100.0 * COUNT(*) FILTER (
           WHERE pme.selection_correct
         ) / NULLIF(COUNT(*), 0), 2
       ) AS accuracy_percent,
       ROUND(AVG(pme.brier_score), 6) AS average_brier_score,
       ROUND(AVG(pme.log_loss), 6) AS average_log_loss
     FROM prediction_market_evaluations pme
     JOIN prediction_markets pm
       ON pm.id = pme.prediction_market_id
     GROUP BY pm.market_code, pm.selection
     ORDER BY pm.market_code, pm.selection`
  );

  const recent = await db.query(
    `SELECT
       pe.prediction_id,
       pe.fixture_id,
       p.home_team_name_snapshot,
       p.away_team_name_snapshot,
       p.competition_name_snapshot,
       pe.actual_home_score,
       pe.actual_away_score,
       pe.actual_outcome,
       pe.predicted_outcome,
       pe.outcome_correct,
       pe.brier_score,
       pe.evaluated_at,
       mv.code AS model_code
     FROM prediction_evaluations pe
     JOIN predictions p ON p.id = pe.prediction_id
     JOIN model_versions mv ON mv.id = p.model_version_id
     ORDER BY pe.evaluated_at DESC
     LIMIT 50`
  );

  return {
    overall: overall.rows[0],
    models: models.rows,
    markets: markets.rows,
    recentEvaluations: recent.rows
  };
}
