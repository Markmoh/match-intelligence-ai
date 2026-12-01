
import { createHash } from 'node:crypto';

const API_BASE = 'https://soccer.highlightly.net';
const TIMEZONE = 'Africa/Nairobi';
const PAGE_SIZE = 100;
const MAX_PAGES_PER_DATE = 5;

export function isFinishedMatch(match) {
  const status = String(match?.state?.description || '')
    .trim()
    .toLowerCase();

  return [
    'finished',
    'finished after extra time',
    'finished after penalties'
  ].includes(status);
}

export function parseFinalScore(match) {
  const value = match?.state?.score?.current;

  if (typeof value !== 'string') return null;

  const parsed = value.match(/^\s*(\d+)\s*[-–:]\s*(\d+)\s*$/);

  if (!parsed) return null;

  return {
    home: Number(parsed[1]),
    away: Number(parsed[2])
  };
}

export function normalizeTeamName(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\b(football club|fc|cf|afc|sc)\b/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

export function dateInNairobi(value) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(new Date(value));

  const values = Object.fromEntries(
    parts.map(part => [part.type, part.value])
  );

  return `${values.year}-${values.month}-${values.day}`;
}

async function fetchMatchesForDate(date, apiKey, fetchImpl) {
  const matches = [];
  let offset = 0;
  let pages = 0;
  let totalCount = Infinity;

  while (offset < totalCount && pages < MAX_PAGES_PER_DATE) {
    const params = new URLSearchParams({
      date,
      timezone: TIMEZONE,
      limit: String(PAGE_SIZE),
      offset: String(offset)
    });

    const url = `${API_BASE}/matches?${params}`;

    const response = await fetchImpl(url, {
      headers: {
        'x-rapidapi-key': apiKey
      },
      signal: AbortSignal.timeout(20000)
    });

    if (!response.ok) {
      const message = await response.text();

      throw new Error(
        `Highlightly returned HTTP ${response.status}: ${message}`
      );
    }

    const body = await response.json();

    const batch = Array.isArray(body?.data) ? body.data : [];

    matches.push(...batch);

    totalCount = Number(
      body?.pagination?.totalCount ?? batch.length
    );

    offset += batch.length;
    pages++;

    if (!batch.length || batch.length < PAGE_SIZE) break;
  }

  if (offset < totalCount) {
    throw new Error(
      `Pagination limit reached for ${date}. Results were not fully checked.`
    );
  }

  return matches;
}

export async function collectFinishedResults({
  db,
  apiKey = process.env.HIGHLIGHTLY_API_KEY,
  fetchImpl = fetch,
  now = new Date(),
  daysBack = 7,
  maxDates = 8,
  providerCode = 'highlightly'
}) {
  if (!db) throw new Error('Database connection is required.');

  if (!apiKey) {
    throw new Error('HIGHLIGHTLY_API_KEY is not configured.');
  }

  const pending = await db.query(
    `SELECT DISTINCT
       f.id AS fixture_id,
       f.provider_id,
       f.provider_fixture_id,
       f.kickoff_at,
       ht.name AS home_team_name,
       at.name AS away_team_name,
       (f.kickoff_at AT TIME ZONE 'Africa/Nairobi')::date::text
         AS match_date
     FROM fixtures f
     JOIN providers pr ON pr.id = f.provider_id
     JOIN teams ht ON ht.id = f.home_team_id
     JOIN teams at ON at.id = f.away_team_id
     WHERE pr.code = $3
       AND f.provider_fixture_id IS NOT NULL
       AND f.kickoff_at <=
           $1::timestamptz - INTERVAL '2 hours'
       AND f.kickoff_at >=
           $1::timestamptz - ($2::int * INTERVAL '1 day')
       AND EXISTS (
         SELECT 1
         FROM predictions p
         WHERE p.fixture_id = f.id
           AND p.is_pregame = TRUE
           AND p.predicted_at <
               COALESCE(p.kickoff_at_snapshot, f.kickoff_at)
       )
       AND NOT EXISTS (
         SELECT 1
         FROM match_outcomes o
         WHERE o.fixture_id = f.id
       )
     ORDER BY match_date ASC, f.id ASC`,
    [now.toISOString(), daysBack, providerCode]
  );

  const dates = [
    ...new Set(pending.rows.map(row => row.match_date))
  ].sort().slice(0, maxDates);

  const selected = pending.rows.filter(
    row => dates.includes(row.match_date)
  );

  const byProviderId = new Map(
    selected.map(row => [
      String(row.provider_fixture_id),
      row
    ])
  );

  let providerRequests = 0;
  let resultsStored = 0;
  let skippedUnconfirmed = 0;
  let skippedIdentityMismatch = 0;

  for (const date of dates) {
    const matches = await fetchMatchesForDate(
      date,
      apiKey,
      fetchImpl
    );

    providerRequests++;

    for (const match of matches) {
      const fixture = byProviderId.get(String(match?.id));

      if (!fixture) continue;

      if (!isFinishedMatch(match)) {
        skippedUnconfirmed++;
        continue;
      }

      const score = parseFinalScore(match);

      if (!score) {
        skippedUnconfirmed++;
        continue;
      }

      const homeName = normalizeTeamName(
        match?.homeTeam?.name
      );

      const awayName = normalizeTeamName(
        match?.awayTeam?.name
      );

      if (
        homeName !== normalizeTeamName(fixture.home_team_name) ||
        awayName !== normalizeTeamName(fixture.away_team_name)
      ) {
        skippedIdentityMismatch++;
        continue;
      }

      const payloadText = JSON.stringify(match);

      const payloadHash = createHash('sha256')
        .update(payloadText)
        .digest('hex');

      const requestPath =
        `/matches?date=${date}&timezone=${TIMEZONE}`;

      const client = await db.connect();

      try {
        await client.query('BEGIN');

        const payload = await client.query(
          `INSERT INTO provider_payloads (
             provider_id,
             entity_type,
             external_id,
             fixture_id,
             request_path,
             payload,
             payload_hash
           )
           VALUES (
             $1, 'match_result', $2, $3, $4, $5::jsonb, $6
           )
           RETURNING id`,
          [
            fixture.provider_id,
            String(match.id),
            fixture.fixture_id,
            requestPath,
            payloadText,
            payloadHash
          ]
        );

        await client.query(
          `INSERT INTO match_outcomes (
             fixture_id,
             home_score,
             away_score,
             status,
             source_payload_id,
             confirmed_at
           )
           VALUES ($1, $2, $3, 'final', $4, NOW())
           ON CONFLICT (fixture_id)
           DO UPDATE SET
             home_score = EXCLUDED.home_score,
             away_score = EXCLUDED.away_score,
             status = 'final',
             source_payload_id = EXCLUDED.source_payload_id,
             confirmed_at = NOW()`,
          [
            fixture.fixture_id,
            score.home,
            score.away,
            payload.rows[0].id
          ]
        );

        await client.query(
          `UPDATE fixtures
           SET home_score = $2,
               away_score = $3,
               status = 'finished',
               source_updated_at = NOW(),
               updated_at = NOW()
           WHERE id = $1`,
          [
            fixture.fixture_id,
            score.home,
            score.away
          ]
        );

        await client.query('COMMIT');

        resultsStored++;

        byProviderId.delete(String(match.id));

      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    }
  }

  return {
    ok: true,
    pendingFixtures: pending.rowCount,
    datesQueried: dates,
    providerRequests,
    resultsStored,
    skippedUnconfirmed,
    skippedIdentityMismatch
  };
}
