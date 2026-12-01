
import express from 'express';
import { getPool } from '../database/pool.js';

const router = express.Router();

router.get('/', async (req, res) => {
  try {
    const db = await getPool();

    const result = await db.query(`
      SELECT
        p.id,
        p.predicted_at,
        p.kickoff_at_snapshot,
        p.home_team_name_snapshot AS home_team,
        p.away_team_name_snapshot AS away_team,
        p.competition_name_snapshot AS competition,
        p.output_snapshot,
        p.evidence_snapshot,
        p.is_pregame,
        f.status AS fixture_status,
        f.home_score,
        f.away_score,
        pe.actual_outcome,
        pe.predicted_outcome,
        pe.outcome_correct,
        pe.brier_score
      FROM predictions p
      LEFT JOIN fixtures f ON f.id = p.fixture_id
      LEFT JOIN prediction_evaluations pe ON pe.prediction_id = p.id
      ORDER BY p.predicted_at DESC, p.id DESC
      LIMIT 100
    `);

    res.json({
      ok: true,
      count: result.rows.length,
      predictions: result.rows.map(row => ({
        id: row.id,
        predictedAt: row.predicted_at,
        kickoffAt: row.kickoff_at_snapshot,
        home: row.home_team,
        away: row.away_team,
        competition: row.competition,
        isPregame: row.is_pregame,
        fixtureStatus: row.fixture_status,
        score: row.home_score === null || row.away_score === null
          ? null
          : `${row.home_score}-${row.away_score}`,
        actualOutcome: row.actual_outcome,
        predictedOutcome: row.predicted_outcome,
        correct: row.outcome_correct,
        brierScore: row.brier_score,
        model: row.output_snapshot?.model || null,
        hotTip: row.output_snapshot?.hotTip || null,
        markets: row.output_snapshot?.markets || null,
        evidence: row.evidence_snapshot || {}
      }))
    });
  } catch (error) {
    console.error('Prediction history error:', error);
    res.status(500).json({
      ok: false,
      error: 'Could not load prediction history.'
    });
  }
});

export default router;
