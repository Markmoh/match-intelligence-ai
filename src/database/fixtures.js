
import { getPool } from './pool.js';

export async function saveFixture(fixture) {
  for (const field of [
    'providerId',
    'providerFixtureId',
    'homeTeamName',
    'awayTeamName'
  ]) {
    if (
      fixture[field] === undefined ||
      fixture[field] === null ||
      String(fixture[field]).trim() === ''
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
      [
        String(fixture.providerId).toLowerCase(),
        String(fixture.providerName || fixture.providerId)
      ]
    );

    const providerId = providerResult.rows[0].id;

    async function findOrCreateTeam(name) {
      const existing = await client.query(
        `SELECT id FROM teams
         WHERE LOWER(name) = LOWER($1)
         ORDER BY id LIMIT 1`,
        [String(name).trim()]
      );

      if (existing.rows.length) return existing.rows[0].id;

      const created = await client.query(
        `INSERT INTO teams (name)
         VALUES ($1) RETURNING id`,
        [String(name).trim()]
      );

      return created.rows[0].id;
    }

    const homeTeamId = await findOrCreateTeam(fixture.homeTeamName);
    const awayTeamId = await findOrCreateTeam(fixture.awayTeamName);

    if (homeTeamId === awayTeamId) {
      throw new Error('Home and away teams cannot be identical.');
    }

    let competitionId = null;
    let seasonId = null;

    if (fixture.competitionName) {
      const competition = await client.query(
        `SELECT id FROM competitions
         WHERE LOWER(name) = LOWER($1)
         ORDER BY id LIMIT 1`,
        [fixture.competitionName]
      );

      if (competition.rows.length) {
        competitionId = competition.rows[0].id;
      } else {
        const created = await client.query(
          `INSERT INTO competitions (name)
           VALUES ($1) RETURNING id`,
          [fixture.competitionName]
        );
        competitionId = created.rows[0].id;
      }
    }

    if (competitionId && fixture.season) {
      const seasonName = String(fixture.season);

      const existingSeason = await client.query(
        `SELECT id FROM seasons
         WHERE competition_id = $1 AND name = $2`,
        [competitionId, seasonName]
      );

      if (existingSeason.rows.length) {
        seasonId = existingSeason.rows[0].id;
      } else {
        const createdSeason = await client.query(
          `INSERT INTO seasons (competition_id, name)
           VALUES ($1, $2) RETURNING id`,
          [competitionId, seasonName]
        );
        seasonId = createdSeason.rows[0].id;
      }
    }

    const externalId = String(fixture.providerFixtureId);

    const saved = await client.query(
      `INSERT INTO fixtures (
         competition_id, season_id, home_team_id, away_team_id,
         kickoff_at, status, venue_name, venue_city,
         home_score, away_score, provider_id, provider_fixture_id,
         source_updated_at
       )
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,NOW())
       ON CONFLICT (provider_id, provider_fixture_id)
       DO UPDATE SET
         competition_id = COALESCE(EXCLUDED.competition_id, fixtures.competition_id),
         season_id = COALESCE(EXCLUDED.season_id, fixtures.season_id),
         kickoff_at = COALESCE(EXCLUDED.kickoff_at, fixtures.kickoff_at),
         status = CASE
           WHEN LOWER(fixtures.status) IN ('finished', 'final', 'cancelled', 'abandoned')
             AND LOWER(EXCLUDED.status) NOT IN ('finished', 'final')
           THEN fixtures.status
           ELSE EXCLUDED.status
         END,
         venue_name = COALESCE(EXCLUDED.venue_name, fixtures.venue_name),
         venue_city = COALESCE(EXCLUDED.venue_city, fixtures.venue_city),
         home_score = COALESCE(EXCLUDED.home_score, fixtures.home_score),
         away_score = COALESCE(EXCLUDED.away_score, fixtures.away_score),
         source_updated_at = NOW(),
         updated_at = NOW()
       RETURNING *`,
      [
        competitionId,
        seasonId,
        homeTeamId,
        awayTeamId,
        fixture.kickoffAt ?? null,
        fixture.status ?? 'scheduled',
        fixture.venue ?? null,
        fixture.venueCity ?? null,
        fixture.homeScore ?? null,
        fixture.awayScore ?? null,
        providerId,
        externalId
      ]
    );

    const record = saved.rows[0];

    // A provider fixture ID must never silently change its teams.
    if (
      String(record.home_team_id) !== String(homeTeamId) ||
      String(record.away_team_id) !== String(awayTeamId)
    ) {
      throw new Error(
        `Provider fixture ${externalId} is already linked to different teams.`
      );
    }

    // Preserve the existing provider-to-canonical identity mapping.
    await client.query(
      `INSERT INTO provider_entities (
         provider_id, entity_type, canonical_id, external_id
       )
       VALUES ($1, 'fixture', $2, $3)
       ON CONFLICT DO NOTHING`,
      [providerId, record.id, externalId]
    );

    const mapping = await client.query(
      `SELECT canonical_id
       FROM provider_entities
       WHERE provider_id = $1
         AND entity_type = 'fixture'
         AND external_id = $2`,
      [providerId, externalId]
    );

    if (
      !mapping.rows.length ||
      String(mapping.rows[0].canonical_id) !== String(record.id)
    ) {
      throw new Error(
        `Provider fixture identity conflict for ${externalId}.`
      );
    }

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
