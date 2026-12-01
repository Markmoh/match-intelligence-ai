
import { getPool } from './pool.js';

export async function saveFixture(fixture) {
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

  const db = await getPool();
  const client = await db.connect();

  try {
    await client.query('BEGIN');

    const providerResult = await client.query(
      `INSERT INTO providers (code, name)
       VALUES ($1, $2)
       ON CONFLICT (code)
       DO UPDATE SET updated_at = NOW()
       RETURNING id`,
      [String(fixture.providerId).toLowerCase(), String(fixture.providerName || fixture.providerId)]
    );

    const providerId = providerResult.rows[0].id;

    async function findOrCreateTeam(name) {
      const existing = await client.query(
        `SELECT id FROM teams
         WHERE LOWER(name) = LOWER($1)
         ORDER BY id LIMIT 1`,
        [name]
      );

      if (existing.rows.length) return existing.rows[0].id;

      const created = await client.query(
        `INSERT INTO teams (name)
         VALUES ($1) RETURNING id`,
        [name]
      );

      return created.rows[0].id;
    }

    const homeTeamId = await findOrCreateTeam(fixture.homeTeamName);
    const awayTeamId = await findOrCreateTeam(fixture.awayTeamName);

    let competitionId = null;

    if (fixture.competitionName) {
      const existingCompetition = await client.query(
        `SELECT id FROM competitions
         WHERE LOWER(name) = LOWER($1)
         ORDER BY id LIMIT 1`,
        [fixture.competitionName]
      );

      if (existingCompetition.rows.length) {
        competitionId = existingCompetition.rows[0].id;
      } else {
        const createdCompetition = await client.query(
          `INSERT INTO competitions (name)
           VALUES ($1) RETURNING id`,
          [fixture.competitionName]
        );

        competitionId = createdCompetition.rows[0].id;
      }
    }

    const saved = await client.query(
      `INSERT INTO fixtures (
        competition_id,
        home_team_id,
        away_team_id,
        kickoff_at,
        status,
        venue_name,
        home_score,
        away_score,
        provider_id,
        provider_fixture_id
      )
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
      ON CONFLICT (provider_id, provider_fixture_id)
      DO UPDATE SET
        competition_id = COALESCE(EXCLUDED.competition_id, fixtures.competition_id),
        home_team_id = EXCLUDED.home_team_id,
        away_team_id = EXCLUDED.away_team_id,
        kickoff_at = COALESCE(EXCLUDED.kickoff_at, fixtures.kickoff_at),
        status = EXCLUDED.status,
        venue_name = COALESCE(EXCLUDED.venue_name, fixtures.venue_name),
        home_score = COALESCE(EXCLUDED.home_score, fixtures.home_score),
        away_score = COALESCE(EXCLUDED.away_score, fixtures.away_score),
        source_updated_at = NOW(),
        updated_at = NOW()
      RETURNING *`,
      [
        competitionId,
        homeTeamId,
        awayTeamId,
        fixture.kickoffAt ?? null,
        fixture.status ?? 'scheduled',
        fixture.venue ?? null,
        fixture.homeScore ?? null,
        fixture.awayScore ?? null,
        providerId,
        String(fixture.providerFixtureId)
      ]
    );

    const record = saved.rows[0];

    await client.query(
      `INSERT INTO provider_entities (
        provider_id, entity_type, canonical_id, external_id
      )
      VALUES ($1, 'fixture', $2, $3)
      ON CONFLICT (provider_id, entity_type, external_id)
      DO UPDATE SET canonical_id = EXCLUDED.canonical_id`,
      [providerId, record.id, String(fixture.providerFixtureId)]
    );

    await client.query('COMMIT');
    return record;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export async function getFixtureByProviderId(providerCode, providerFixtureId) {
  const db = await getPool();

  const result = await db.query(
    `SELECT f.*
     FROM fixtures f
     JOIN providers p ON p.id = f.provider_id
     WHERE p.code = $1
       AND f.provider_fixture_id = $2
     LIMIT 1`,
    [String(providerCode).toLowerCase(), String(providerFixtureId)]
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
