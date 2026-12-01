import { getPool } from './pool.js';
import { savePrediction } from './predictions.js';

const MODEL_CODE = 'evidence-first-poisson-v3';

export async function saveResearchPrediction(research) {
  const db = await getPool();

  const modelResult = await db.query(
    'SELECT id FROM model_versions WHERE code = $1 LIMIT 1',
    [MODEL_CODE]
  );

  if (!modelResult.rows.length) {
    throw new Error(`Model version ${MODEL_CODE} is not registered.`);
  }

  const modelVersionId = modelResult.rows[0].id;
  const model = research.model;
  const markets = research.markets;

  const stored = await savePrediction(db, {
    modelVersionId,
    homeTeamName: research.teams.home.name,
    awayTeamName: research.teams.away.name,
    competitionName: research.fixture.leagueName,
    kickoffAt: research.fixture.kickoff || research.fixture.date || null,

    inputSnapshot: {
      fixture: research.fixture,
      homeForm: research.recent.home,
      awayForm: research.recent.away,
      headToHead: research.h2h
    },

    outputSnapshot: {
      engine: research.engine,
      model,
      markets,
      hotTip: research.hotTip
    },

    evidenceSnapshot: {
      retrievedAt: research.retrievedAt,
      coverage: model.evidenceCoverage,
      warnings: research.warnings
    },

    markets: [
      { marketCode: '1X2', selection: 'Home', probability: model.outcomes.home / 100 },
      { marketCode: '1X2', selection: 'Draw', probability: model.outcomes.draw / 100 },
      { marketCode: '1X2', selection: 'Away', probability: model.outcomes.away / 100 },
      { marketCode: 'BTTS', selection: 'Yes', probability: markets.goals.bothTeamsToScore.yes / 100 },
      { marketCode: 'BTTS', selection: 'No', probability: markets.goals.bothTeamsToScore.no / 100 },
      ...markets.goals.overUnder.flatMap(item => [
        { marketCode: `TOTAL_${item.line}`, selection: 'Over', probability: item.over / 100 },
        { marketCode: `TOTAL_${item.line}`, selection: 'Under', probability: item.under / 100 }
      ])
    ]
  });

  return stored;
}
