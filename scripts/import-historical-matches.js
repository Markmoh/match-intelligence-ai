
import { createHash } from 'node:crypto';
import { getPool, closePool } from '../src/database/pool.js';
import { saveFixture } from '../src/database/fixtures.js';
import { saveMatchOutcome } from '../src/database/outcomes.js';

const API_BASE = 'https://soccer.highlightly.net';
const TIMEZONE = 'Africa/Nairobi';
const TARGET_MATCHES = 30;
const MAX_DAYS = 7;
const PAGE_SIZE = 100;

function nairobiDate(value) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(value);

  const values = Object.fromEntries(
    parts.map(part => [part.type, part.value])
  );

  return `${values.year}-${values.month}-${values.day}`;
}

function previousDate(date, days) {
  const value = new Date(`${date}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() - days);
  return value.toISOString().slice(0, 10);
}

function isFinished(match) {
  const status = String(match?.state?.description || '')
    .trim()
    .toLowerCase();

  return [
    'finished',
    'finished after extra time',
    'finished after penalties'
  ].includes(status);
}

function finalScore(match) {
  const value = match?.state?.score?.current;

  if (typeof value !== 'string') return null;

  const result = value.match(/^\s*(\d+)\s*[-–:]\s*(\d+)\s*$/);

  if (!result) return null;

  return {
    home: Number(result[1]),
    away: Number(result[2])
  };
}

async function fetchDate(date, apiKey) {
  const params = new URLSearchParams({
    date,
    timezone: TIMEZONE,
    limit: String(PAGE_SIZE),
    offset: '0'
  });

  const response = await fetch(`${API_BASE}/matches?${params}`, {
    headers: {
      'x-rapidapi-key': apiKey
    },
    signal: AbortSignal.timeout(20000)
  });

  if (!response.ok) {
    throw new Error(
      `Highlightly HTTP ${response.status}: ${await response.text()}`
    );
  }

  const body = await response.json();

  if (!Array.isArray(body.data)) {
    throw new Error(`Unexpected Highlightly response for ${date}.`);
  }

  return {
    matches: body.data,
    totalCount: Number(body.pagination?.totalCount ?? body.data.length),
    quotaRemaining: response.headers.get('x-ratelimit-requests-remaining'),
    plan: body.plan?.tier ?? null
  };
}

async function storeMatch(db, match, requestDate) {
  const score = finalScore(match);

  if (!score || !isFinished(match)) {
    return false;
  }

  const home = match.homeTeam?.name;
  const away = match.awayTeam?.name;
  const providerFixtureId = match.id;

  if (!home || !away || providerFixtureId === undefined) {
    return false;
  }

  const kickoff = match.date ? new Date(match.date) : null;

  if (!kickoff || Number.isNaN(kickoff.getTime())) {
    return false;
  }

  const competition =
    match.league?.name ||
    match.leagueName ||
    'Unknown competition';

  const fixture = await saveFixture({
    providerId: 'highlightly',
    providerName: 'Highlightly',
    providerFixtureId,
    homeTeamName: home,
    awayTeamName: away,
    competitionName: competition,
    season: match.league?.season
      ? String(match.league.season)
      : null,
    kickoffAt: kickoff.toISOString(),
    status: 'finished',
    homeScore: score.home,
    awayScore: score.away,
    venue: match.venue?.name ?? null,
    venueCity: match.venue?.city ?? null
  });

  const payloadText = JSON.stringify(match);
  const payloadHash = createHash('sha256')
    .update(payloadText)
    .digest('hex');

  const requestPath =
    `/matches?date=${requestDate}&timezone=${TIMEZONE}`;

  let payload = await db.query(
    `SELECT id
     FROM provider_payloads
     WHERE provider_id = $1
       AND entity_type = 'historical_match_import'
       AND external_id = $2
       AND payload_hash = $3
     ORDER BY id DESC
     LIMIT 1`,
    [fixture.provider_id, String(providerFixtureId), payloadHash]
  );

  let payloadId = payload.rows[0]?.id;

  if (!payloadId) {
    const inserted = await db.query(
      `INSERT INTO provider_payloads (
         provider_id,
         entity_type,
         external_id,
         fixture_id,
         request_path,
         payload,
         payload_hash
       )
       VALUES ($1, 'historical_match_import', $2, $3, $4, $5::jsonb, $6)
       RETURNING id`,
      [
        fixture.provider_id,
        String(providerFixtureId),
        fixture.id,
        requestPath,
        payloadText,
        payloadHash
      ]
    );

    payloadId = inserted.rows[0].id;
  }

  await saveMatchOutcome({
    fixtureId: fixture.id,
    homeScore: score.home,
    awayScore: score.away,
    status: 'final',
    sourcePayloadId: payloadId
  });

  return true;
}

async function main() {
  const apiKey = process.env.HIGHLIGHTLY_API_KEY;

  if (!apiKey) {
    throw new Error('HIGHLIGHTLY_API_KEY is missing.');
  }

  const db = await getPool();

  try {
    const today = nairobiDate(new Date());
    const collected = new Map();
    const datesQueried = [];
    const warnings = [];

    console.log('MATCH INTELLIGENCE AI - HISTORICAL IMPORT');
    console.log(`Target: ${TARGET_MATCHES} completed matches`);
    console.log(`Maximum API dates: ${MAX_DAYS}`);

    for (let day = 0; day < MAX_DAYS; day++) {
      if (collected.size >= TARGET_MATCHES) break;

      const date = previousDate(today, day);
      console.log(`Checking ${date}...`);

      const result = await fetchDate(date, apiKey);
      datesQueried.push(date);

      if (result.plan) {
        console.log(`Highlightly plan: ${result.plan}`);
      }

      if (result.quotaRemaining !== null) {
        console.log(`API requests remaining: ${result.quotaRemaining}`);
      }

      if (result.totalCount > PAGE_SIZE) {
        warnings.push(
          `${date} has ${result.totalCount} matches; only the first ${PAGE_SIZE} were checked to protect API quota.`
        );
      }

      for (const match of result.matches) {
        if (!isFinished(match) || !finalScore(match)) continue;
        if (match.id === undefined || match.id === null) continue;

        collected.set(String(match.id), {
          match,
          requestDate: date
        });
      }
    }

    const selected = [...collected.values()]
      .sort((a, b) => {
        return new Date(b.match.date) - new Date(a.match.date);
      })
      .slice(0, TARGET_MATCHES);

    let imported = 0;
    let failed = 0;

    for (const item of selected) {
      try {
        const saved = await storeMatch(
          db,
          item.match,
          item.requestDate
        );

        if (saved) imported++;
      } catch (error) {
        failed++;
        console.error(
          `Could not import match ${item.match.id}: ${error.message}`
        );
      }
    }

    const summary = await db.query(
      `SELECT
         COUNT(*)::int AS imported_fixtures,
         COUNT(*) FILTER (
           WHERE EXISTS (
             SELECT 1
             FROM match_outcomes o
             WHERE o.fixture_id = f.id
               AND LOWER(o.status) = 'final'
           )
         )::int AS fixtures_with_final_outcomes
       FROM fixtures f
       JOIN providers p ON p.id = f.provider_id
       WHERE p.code = 'highlightly'
         AND f.status = 'finished'`
    );

    const output = {
      ok: failed === 0,
      target: TARGET_MATCHES,
      importedThisRun: imported,
      failed,
      datesQueried,
      historicalFixturesInDatabase:
        summary.rows[0].imported_fixtures,
      fixturesWithFinalOutcomes:
        summary.rows[0].fixtures_with_final_outcomes,
      warnings
    };

    console.log('\nHISTORICAL IMPORT SUMMARY');
    console.log(JSON.stringify(output, null, 2));

    if (failed > 0) {
      process.exitCode = 1;
    }
  } finally {
    await closePool();
  }
}

main().catch(async error => {
  console.error('HISTORICAL IMPORT FAILED:', error.message);
  try {
    await closePool();
  } catch {}
  process.exitCode = 1;
});
