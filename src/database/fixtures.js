
import { getPool } from './pool.js';

export async function saveFixture(fixture) {
  const db = await getPool();

  const required = [
    'providerId',
    'providerFixtureId',
    'homeTeamName',
    'awayTeamName'
  ];

  for (const field of required) {
    if (
      fixture[field] === undefined ||
      fixture[field] === null ||
      fixture[field] === ''
    ) {
      throw new TypeError(`Missing required fixture field: ${field}`);
    }
  }

  const result = await db.query(
    `INSERT INTO fixtures (
      provider_id,
      provider_fixture_id,
      competition_name,
      season,
      home_team_name,
      away_team_name,
      kickoff_at,
      venue,
      status,
      home_score,
      away_score,
      result_updated_at
    )
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,
      CASE WHEN $10::integer IS NOT NULL
        AND $11::integer IS NOT NULL THEN NOW()
        ELSE NULL END
    )
    ON CONFLICT (provider_id, provider_fixture_id)
    DO UPDATE SET
      competition_name = COALESCE(EXCLUDED.competition_name, fixtures.competition_name),
      season = COALESCE(EXCLUDED.season, fixtures.season),
      home_team_name = EXCLUDED.home_team_name,
      away_team_name = EXCLUDED.away_team_name,
      kickoff_at = COALESCE(EXCLUDED.kickoff_at, fixtures.kickoff_at),
      venue = COALESCE(EXCLUDED.venue, fixtures.venue),
      status = EXCLUDED.status,
      home_score = COALESCE(EXCLUDED.home_score, fixtures.home_score),
      away_score = COALESCE(EXCLUDED.away_score, fixtures.away_score),
      result_updated_at = CASE
        WHEN EXCLUDED.home_score IS NOT NULL
         AND EXCLUDED.away_score IS NOT NULL
        THEN NOW()
        ELSE fixtures.result_updated_at
      END,
      updated_at = NOW()
    RETURNING *`,
    [
      String(fixture.providerId),
      String(fixture.providerFixtureId),
      fixture.competitionName ?? null,
      fixture.season == null ? null : String(fixture.season),
      fixture.homeTeamName,
      fixture.awayTeamName,
      fixture.kickoffAt ?? null,
      fixture.venue ?? null,
      fixture.status ?? 'scheduled',
      fixture.homeScore ?? null,
      fixture.awayScore ?? null
    ]
  );

  return result.rows[0];
}

export async function getFixtureByProviderId(providerId, providerFixtureId) {
  const db = await getPool();

  const result = await db.query(
    `SELECT *
     FROM fixtures
     WHERE provider_id = $1
       AND provider_fixture_id = $2
     LIMIT 1`,
    [String(providerId), String(providerFixtureId)]
  );

  return result.rows[0] ?? null;
}

export async function linkPredictionToFixture(predictionId, fixtureId) {
  const db = await getPool();

  const result = await db.query(
    `UPDATE predictions
     SET fixture_id = $1
     WHERE id = $2
     RETURNING id, fixture_id`,
    [fixtureId, predictionId]
  );

  return result.rows[0] ?? null;
}
