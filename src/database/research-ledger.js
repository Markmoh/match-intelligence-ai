
import { getPool } from './pool.js';
import { savePrediction } from './predictions.js';
import { saveFixture } from './fixtures.js';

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

  const model = research.model;
  const markets = research.markets;

  const venue = typeof research.fixture.venue === 'string'
    ? research.fixture.venue
    : research.fixture.venue?.name ?? null;

  const fixture = await saveFixture({
    providerId: 'highlightly',
    providerName: 'Highlightly',
    providerFixtureId: research.fixture.id,
    competitionName: research.fixture.leagueName,
    season: research.fixture.season,
    homeTeamName: research.teams.home.name,
    awayTeamName: research.teams.away.name,
    kickoffAt: research.fixture.kickoff || research.fixture.date,
    venue,
    status: 'scheduled'
  });

  return savePrediction(db, {
    fixtureId: fixture.id,
    providerId: fixture.provider_id,
    modelVersionId: modelResult.rows[0].id,
    homeTeamName: research.teams.home.name,
    awayTeamName: research.teams.away.name,
    competitionName: research.fixture.leagueName,
    kickoffAt: research.fixture.kickoff || research.fixture.date,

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
}
