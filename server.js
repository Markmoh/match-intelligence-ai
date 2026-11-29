
import express from "express";
import dotenv from "dotenv";

dotenv.config();

const app = express();
const PORT = process.env.PORT || 3000;

const HIGHLIGHTLY_KEY = process.env.HIGHLIGHTLY_API_KEY;
const HIGHLIGHTLY_BASE = "https://soccer.highlightly.net";
const API_FOOTBALL_KEY = process.env.API_FOOTBALL_KEY;
const API_FOOTBALL_BASE = "https://v3.football.api-sports.io";
const TIMEZONE = "Africa/Nairobi";

// --------------------------------------------------
// MIDDLEWARE
// --------------------------------------------------

app.use((req, res, next) => {
  res.header("Access-Control-Allow-Origin", "*");
  res.header("Access-Control-Allow-Headers", "Origin, X-Requested-With, Content-Type, Accept, Authorization");
  res.header("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

app.use(express.json({ limit: "1mb" }));
app.use(express.static("public"));

const enc = encodeURIComponent;
const arr = value => Array.isArray(value) ? value : [];
const rows = body => Array.isArray(body) ? body : Array.isArray(body?.data) ? body.data : [];
const first = body => Array.isArray(body) ? body[0] : Array.isArray(body?.data) ? body.data[0] : body;
const round = value => Number((value * 100).toFixed(2));

function currentSeason() {
  const date = new Date();
  return date.getMonth() < 6 ? date.getFullYear() - 1 : date.getFullYear();
}

function localDate() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: TIMEZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).format(new Date());
}

function validDate(value) {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(value || "")) &&
    !Number.isNaN(Date.parse(`${value}T00:00:00Z`));
}

// --------------------------------------------------
// CACHE + PROVIDER PROTECTION
// --------------------------------------------------

const CACHE = new Map();
const IN_FLIGHT = new Map();

const DEFAULT_TTL = 60 * 60 * 1000;
const TEAM_TTL = 12 * 60 * 60 * 1000;
const FORM_TTL = 30 * 60 * 1000;
const H2H_TTL = 6 * 60 * 60 * 1000;
const LEAGUE_TTL = 12 * 60 * 60 * 1000;
const FIXTURE_TTL = 2 * 60 * 1000;
const MATCH_DETAIL_TTL = 6 * 60 * 60 * 1000;

let providerBlockedUntil = 0;
let providerBlockReason = null;
let lastProviderSuccessAt = null;
let lastProviderErrorAt = null;

function getRetryAfterMs(response) {
  const value = response.headers.get("retry-after");
  if (!value) return 0;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds > 0) return seconds * 1000;
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : 0;
}

function activateProviderBlock(response, message) {
  providerBlockedUntil = Date.now() + Math.max(
    getRetryAfterMs(response),
    24 * 60 * 60 * 1000
  );
  providerBlockReason = message;
  lastProviderErrorAt = new Date().toISOString();
}

async function highlightly(path) {
  if (!HIGHLIGHTLY_KEY) {
    throw new Error("Highlightly API key is missing. Add HIGHLIGHTLY_API_KEY in Render environment variables.");
  }

  if (Date.now() < providerBlockedUntil) {
    const minutes = Math.ceil((providerBlockedUntil - Date.now()) / 60000);
    const error = new Error(`Highlightly requests are paused after a rate-limit response. Protection window remaining: approximately ${minutes} minutes.`);
    error.status = 429;
    error.providerBlocked = true;
    throw error;
  }

  const response = await fetch(`${HIGHLIGHTLY_BASE}${path}`, {
    headers: { "x-rapidapi-key": HIGHLIGHTLY_KEY },
    signal: AbortSignal.timeout(15000)
  });

  const raw = await response.text();
  let body;
  try {
    body = raw ? JSON.parse(raw) : {};
  } catch {
    body = { message: raw || "Unreadable provider response." };
  }

  if (!response.ok) {
    const message = body?.message || body?.error || `Highlightly error: ${response.status}`;
    if (response.status === 429) activateProviderBlock(response, String(message));
    const error = new Error(`Highlightly error: ${response.status} — ${message}`);
    error.status = response.status;
    error.providerBlocked = response.status === 429;
    throw error;
  }

  lastProviderSuccessAt = new Date().toISOString();
  return body;
}

function cacheStatus() {
  const now = Date.now();
  let fresh = 0;
  let stale = 0;

  for (const item of CACHE.values()) {
    if (now - item.at <= item.ttl) fresh++;
    else stale++;
  }

  return {
    entries: CACHE.size,
    freshEntries: fresh,
    staleEntries: stale,
    inFlightRequests: IN_FLIGHT.size,
    providerBlocked: now < providerBlockedUntil,
    providerBlockedUntil: providerBlockedUntil ? new Date(providerBlockedUntil).toISOString() : null,
    providerBlockReason,
    lastProviderSuccessAt,
    lastProviderErrorAt
  };
}

async function cached(path, ttl = DEFAULT_TTL) {
  const key = String(path);
  const now = Date.now();
  const saved = CACHE.get(key);

  if (saved && now - saved.at < saved.ttl) return saved.data;
  if (IN_FLIGHT.has(key)) return IN_FLIGHT.get(key);

  const request = (async () => {
    try {
      const data = await highlightly(key);
      CACHE.set(key, { at: Date.now(), ttl, data });
      return data;
    } catch (error) {
      if (saved) {
        console.warn(`Serving stale cache for ${key}: ${error.message}`);
        return saved.data;
      }
      throw error;
    } finally {
      IN_FLIGHT.delete(key);
    }
  })();

  IN_FLIGHT.set(key, request);
  return request;
}

function sendProviderError(res, error) {
  res.status(error.status === 429 ? 429 : 502).json({
    ok: false,
    error: error.message,
    provider: "Highlightly",
    rateLimited: error.status === 429 || !!error.providerBlocked
  });
}

// --------------------------------------------------
// OPTIONAL API-FOOTBALL HELPER
// --------------------------------------------------

async function apiFootball(path) {
  if (!API_FOOTBALL_KEY) throw new Error("API_FOOTBALL_KEY is not configured.");

  const response = await fetch(`${API_FOOTBALL_BASE}${path}`, {
    headers: { "x-apisports-key": API_FOOTBALL_KEY },
    signal: AbortSignal.timeout(15000)
  });

  if (!response.ok) throw new Error(`API-Football returned HTTP ${response.status}`);

  const body = await response.json();
  if (body.errors && Object.keys(body.errors).length) throw new Error(JSON.stringify(body.errors));
  return body;
}

// --------------------------------------------------
// MATCH HELPERS
// --------------------------------------------------

function getScore(match) {
  const value = match?.state?.score?.current;
  if (typeof value !== "string") return null;
  const found = value.match(/(\d+)\s*[-–:]\s*(\d+)/);
  return found ? { home: Number(found[1]), away: Number(found[2]) } : null;
}

function normalizeMatch(match, detail = null) {
  const venue = detail?.venue || match?.venue || null;
  const state = match?.state || {};

  return {
    id: match?.id,
    date: match?.date || null,
    timezone: TIMEZONE,
    homeTeam: {
      id: match?.homeTeam?.id,
      name: match?.homeTeam?.name || "Home team",
      logo: match?.homeTeam?.logo || null
    },
    awayTeam: {
      id: match?.awayTeam?.id,
      name: match?.awayTeam?.name || "Away team",
      logo: match?.awayTeam?.logo || null
    },
    league: {
      id: match?.league?.id,
      name: match?.league?.name || "Competition",
      logo: match?.league?.logo || null,
      season: match?.league?.season || null
    },
    status: {
      description: state.description || "Unknown",
      short: state.short || null,
      clock: state.clock ?? null,
      score: state.score?.current || null
    },
    venue: {
      name: venue?.name || null,
      city: venue?.city || null,
      country: venue?.country || null,
      capacity: venue?.capacity || null
    },
    referee: detail?.referee?.name || null
  };
}

async function mapLimit(items, limit, worker) {
  const output = new Array(items.length);
  let next = 0;

  async function run() {
    while (true) {
      const index = next++;
      if (index >= items.length) return;
      try {
        output[index] = await worker(items[index], index);
      } catch {
        output[index] = null;
      }
    }
  }

  await Promise.all(Array.from(
    { length: Math.min(limit, items.length) },
    () => run()
  ));

  return output;
}

// --------------------------------------------------
// TEAM IDENTIFICATION
// --------------------------------------------------

function normalizeTeamName(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\b(football club|fc|cf|afc|sc)\b/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
}

function findTeam(body, name) {
  const teams = rows(body).filter(team => team?.id && team?.name);
  const target = normalizeTeamName(name);
  if (!target) return null;

  const exact = teams.find(team => normalizeTeamName(team.name) === target);
  if (exact) return exact;

  const targetTokens = target.split(" ").filter(Boolean);

  const ranked = teams.map(team => {
    const tokens = normalizeTeamName(team.name).split(" ").filter(Boolean);
    const overlap = targetTokens.filter(token => tokens.includes(token)).length;
    return { team, score: overlap / Math.max(targetTokens.length, tokens.length) };
  }).sort((a, b) => b.score - a.score);

  if (!ranked.length || ranked[0].score < 0.8) return null;
  if (ranked[1] && ranked[0].score - ranked[1].score < 0.08) return null;
  return ranked[0].team;
}

// --------------------------------------------------
// TEAM FORM
// --------------------------------------------------

function summarizeTeamForm(body, teamId, detailed = false) {
  let goalsScored = 0;
  let goalsConceded = 0;
  let wins = 0;
  let draws = 0;
  let losses = 0;
  const fixtures = [];

  for (const match of rows(body)) {
    const score = getScore(match);
    if (!score) continue;

    const homeId = String(match.homeTeam?.id);
    const awayId = String(match.awayTeam?.id);
    const id = String(teamId);

    let scored;
    let conceded;
    let isHome;

    if (homeId === id) {
      scored = score.home;
      conceded = score.away;
      isHome = true;
    } else if (awayId === id) {
      scored = score.away;
      conceded = score.home;
      isHome = false;
    } else continue;

    goalsScored += scored;
    goalsConceded += conceded;

    const result = scored > conceded ? "W" : scored === conceded ? "D" : "L";
    if (result === "W") wins++;
    else if (result === "D") draws++;
    else losses++;

    fixtures.push({
      date: match.date || null,
      home: match.homeTeam?.name,
      away: match.awayTeam?.name,
      opponent: isHome ? match.awayTeam?.name : match.homeTeam?.name,
      opponentId: isHome ? match.awayTeam?.id : match.homeTeam?.id,
      isHome,
      goalsFor: scored,
      goalsAgainst: conceded,
      score: `${score.home}-${score.away}`,
      ...(detailed ? { result } : {})
    });
  }

  const played = fixtures.length;

  if (detailed) {
    return {
      played, goalsScored, goalsConceded, wins, draws, losses, fixtures,
      averageScored: played ? goalsScored / played : 0,
      averageConceded: played ? goalsConceded / played : 0
    };
  }

  return {
    played,
    gf: played ? goalsScored / played : 1.2,
    ga: played ? goalsConceded / played : 1.2,
    wins, draws, losses, fixtures
  };
}

// --------------------------------------------------
// PREDICTION MODEL V2.0
// --------------------------------------------------

const MODEL_BASELINES = { homeGoals: 1.45, awayGoals: 1.15 };
const MODEL_PRIOR_MATCHES = 2.5;

function weightedVenueRates(form, isHome, baseline) {
  const dated = [...form.fixtures].sort((a, b) => {
    const da = Date.parse(a.date || "") || 0;
    const db = Date.parse(b.date || "") || 0;
    return da && db ? db - da : 0;
  });

  const venue = dated.filter(match => match.isHome === isHome);
  const selected = venue.length ? venue : dated;

  let totalWeight = 0;
  let scoredWeight = 0;
  let concededWeight = 0;

  selected.forEach((match, index) => {
    const weight = Math.pow(0.82, index);
    totalWeight += weight;
    scoredWeight += match.goalsFor * weight;
    concededWeight += match.goalsAgainst * weight;
  });

  const denominator = totalWeight + MODEL_PRIOR_MATCHES;

  return {
    matches: venue.length,
    effectiveMatches: Number(totalWeight.toFixed(2)),
    scored: Number(((scoredWeight + baseline * MODEL_PRIOR_MATCHES) / denominator).toFixed(3)),
    conceded: Number(((concededWeight + baseline * MODEL_PRIOR_MATCHES) / denominator).toFixed(3)),
    usedFallbackVenue: venue.length === 0
  };
}

function buildTeamStrength(form, venue, baseline) {
  const rates = weightedVenueRates(form, venue, baseline);
  return {
    ...rates,
    attack: Number((rates.scored / baseline).toFixed(3)),
    defensiveWeakness: Number((rates.conceded / baseline).toFixed(3))
  };
}

function buildExpectedGoals(homeForm, awayForm) {
  const home = buildTeamStrength(homeForm, true, MODEL_BASELINES.homeGoals);
  const awayDefence = buildTeamStrength(awayForm, false, MODEL_BASELINES.homeGoals);
  const away = buildTeamStrength(awayForm, false, MODEL_BASELINES.awayGoals);
  const homeDefence = buildTeamStrength(homeForm, true, MODEL_BASELINES.awayGoals);

  const lambdaHome = Math.max(0.2, Math.min(4.8,
    MODEL_BASELINES.homeGoals * Math.sqrt(home.attack * awayDefence.defensiveWeakness)
  ));

  const lambdaAway = Math.max(0.2, Math.min(4.8,
    MODEL_BASELINES.awayGoals * Math.sqrt(away.attack * homeDefence.defensiveWeakness)
  ));

  const venueSamples = home.matches + away.matches;
  const confidenceScore = Math.max(35, Math.min(78, Math.round(
    42 + venueSamples * 3.6 + Math.min(homeForm.played, awayForm.played) * 1.2
  )));

  return {
    lambdaHome,
    lambdaAway,
    strengths: {
      homeAttack: home.attack,
      homeDefenceWeakness: homeDefence.defensiveWeakness,
      awayAttack: away.attack,
      awayDefenceWeakness: away.defensiveWeakness
    },
    samples: {
      homeTeamHomeMatches: home.matches,
      homeTeamAwayMatches: homeDefence.matches,
      awayTeamHomeMatches: awayDefence.matches,
      awayTeamAwayMatches: away.matches,
      homeFallbackUsed: home.usedFallbackVenue,
      awayFallbackUsed: away.usedFallbackVenue
    },
    confidence: {
      score: confidenceScore,
      label: confidenceScore >= 65 ? "Moderate" : "Limited",
      explanation: "Indicative data coverage score, not a measured probability accuracy rate."
    }
  };
}

// --------------------------------------------------
// HOT TIP ENGINE
// --------------------------------------------------

function buildHotTip(markets, model, warnings = []) {
  const candidates = [];
  const add = (selection, probability, market) => {
    const value = Number(probability);
    if (Number.isFinite(value) && value >= 0 && value <= 100) {
      candidates.push({ selection, probability: value, market });
    }
  };

  const core = markets?.coreOutcomes || {};
  const goals = markets?.goals || {};

  add("Home or Draw (1X)", core.doubleChance?.["1X"], "Double Chance");
  add("Draw or Away (X2)", core.doubleChance?.X2, "Double Chance");
  add("Home or Away (12)", core.doubleChance?.["12"], "Double Chance");

  for (const item of goals.overUnder || []) {
    if ([1.5, 2.5, 3.5].includes(Number(item.line))) {
      add(`Over ${item.line} Goals`, item.over, "Goals");
      add(`Under ${item.line} Goals`, item.under, "Goals");
    }
  }

  add("Both Teams to Score — Yes", goals.bothTeamsToScore?.yes, "BTTS");
  add("Both Teams to Score — No", goals.bothTeamsToScore?.no, "BTTS");

  const candidatesSorted = candidates.sort((a, b) => b.probability - a.probability);
  const best = candidatesSorted[0];
  const coverage = Number(model?.confidence?.score || 0);

  if (!best || best.probability < 75 || coverage < 45) {
    return {
      available: false,
      selection: null,
      probability: null,
      confidence: "Insufficient",
      message: "No strong tip: no available selection met the probability and data-coverage requirements.",
      reason: "The engine will not promote a weak selection just to produce a tip."
    };
  }

  const confidence = coverage >= 65 ? "Moderate" : "Limited";

  return {
    available: true,
    selection: best.selection,
    probability: Number(best.probability.toFixed(1)),
    market: best.market,
    confidence,
    message: "Highest qualifying model projection. This is an estimated probability, not a proven hit rate.",
    reasons: [
      `The model estimates this selection at ${best.probability.toFixed(1)}%.`,
      `The underlying data coverage score is ${coverage}/100; this is not an accuracy score.`,
      "The selection is derived from the same strength-adjusted Poisson goal model as the other markets."
    ],
    warnings: warnings.slice(0, 3)
  };
}

// --------------------------------------------------
// HEALTH + CACHE
// --------------------------------------------------

app.get("/api/health", (req, res) => {
  const cache = cacheStatus();
  res.json({
    ok: true,
    configured: !!HIGHLIGHTLY_KEY,
    provider: "Highlightly",
    highlightlyConfigured: !!HIGHLIGHTLY_KEY,
    apiFootballConfigured: !!API_FOOTBALL_KEY,
    cache,
    status: cache.providerBlocked ? "provider_rate_limited" : "online"
  });
});

app.get("/api/cache", (req, res) => {
  res.json({ ok: true, provider: "Highlightly", cache: cacheStatus() });
});

// --------------------------------------------------
// FIXTURES CENTRE
// GET /api/fixtures?date=YYYY-MM-DD&leagueId=123&limit=20
// --------------------------------------------------

app.get("/api/fixtures", async (req, res) => {
  try {
    const date = String(req.query.date || localDate());
    if (!validDate(date)) {
      return res.status(400).json({ ok: false, error: "Use date format YYYY-MM-DD." });
    }

    const limit = Math.max(1, Math.min(30, Number(req.query.limit) || 20));
    const leagueId = String(req.query.leagueId || "").trim();

    const params = new URLSearchParams({
      date,
      timezone: TIMEZONE,
      limit: String(limit),
      offset: "0"
    });

    if (leagueId) params.set("leagueId", leagueId);

    const body = await cached(`/matches?${params.toString()}`, FIXTURE_TTL);
    const matches = rows(body).filter(match => match?.id);

    // Enrich a maximum of eight fixtures with venue details.
    // Detail requests are cached for six hours and limited to three at a time.
    const enrichCount = Math.min(matches.length, 8);
    const details = await mapLimit(matches.slice(0, enrichCount), 3, async match => {
      const detailBody = await cached(`/matches/${enc(match.id)}`, MATCH_DETAIL_TTL);
      return first(detailBody);
    });

    const detailById = new Map();
    matches.slice(0, enrichCount).forEach((match, index) => {
      detailById.set(String(match.id), details[index]);
    });

    const fixtures = matches.map(match =>
      normalizeMatch(match, detailById.get(String(match.id)) || null)
    );

    res.json({
      ok: true,
      provider: "Highlightly",
      date,
      timezone: TIMEZONE,
      count: fixtures.length,
      totalCount: body?.pagination?.totalCount ?? fixtures.length,
      venueEnriched: Math.min(enrichCount, fixtures.length),
      fixtures
    });
  } catch (error) {
    sendProviderError(res, error);
  }
});

// Get or refresh venue details for one selected fixture.
app.get("/api/fixtures/:id", async (req, res) => {
  try {
    const id = String(req.params.id || "").trim();
    if (!/^\d+$/.test(id)) {
      return res.status(400).json({ ok: false, error: "Invalid match ID." });
    }

    const body = await cached(`/matches/${enc(id)}`, MATCH_DETAIL_TTL);
    const detail = first(body);

    if (!detail) {
      return res.status(404).json({ ok: false, error: "Match details were not returned." });
    }

    res.json({
      ok: true,
      provider: "Highlightly",
      fixture: normalizeMatch(detail, detail)
    });
  } catch (error) {
    sendProviderError(res, error);
  }
});

// --------------------------------------------------
// DIAGNOSTIC ROUTES
// --------------------------------------------------

app.get("/api/highlightly-test", async (req, res) => {
  try {
    const body = await cached("/events/1403751665", MATCH_DETAIL_TTL);
    res.json({ ok: true, provider: "Highlightly", count: rows(body).length, results: rows(body), pagination: body?.pagination ?? null, plan: body?.plan ?? null });
  } catch (error) { sendProviderError(res, error); }
});

app.get("/api/highlightly-team-test", async (req, res) => {
  try {
    const name = String(req.query.name || "Orlando Pirates");
    const body = await cached(`/teams?name=${enc(name)}&type=club`, TEAM_TTL);
    res.json({ ok: true, provider: "Highlightly", search: name, count: rows(body).length, results: rows(body) });
  } catch (error) { sendProviderError(res, error); }
});

app.get("/api/highlightly-form-test", async (req, res) => {
  try {
    const teamId = String(req.query.teamId || "2298484");
    const body = await cached(`/last-five-games?teamId=${enc(teamId)}`, FORM_TTL);
    res.json({ ok: true, provider: "Highlightly", teamId, count: rows(body).length, results: rows(body) });
  } catch (error) { sendProviderError(res, error); }
});

app.get("/api/highlightly-match-test", async (req, res) => {
  try {
    const matchId = String(req.query.matchId || "1402591752");
    const body = await cached(`/matches/${enc(matchId)}`, MATCH_DETAIL_TTL);
    res.json({ ok: true, provider: "Highlightly", matchId, result: body });
  } catch (error) { sendProviderError(res, error); }
});

app.get("/api/highlightly-h2h-test", async (req, res) => {
  try {
    const one = String(req.query.teamIdOne || "2298484");
    const two = String(req.query.teamIdTwo || "13222771");
    const body = await cached(`/head-2-head?teamIdOne=${enc(one)}&teamIdTwo=${enc(two)}`, H2H_TTL);
    res.json({ ok: true, provider: "Highlightly", teamIdOne: one, teamIdTwo: two, count: rows(body).length, results: rows(body) });
  } catch (error) { sendProviderError(res, error); }
});

app.get("/api/highlightly-statistics-test", async (req, res) => {
  try {
    const id = String(req.query.matchId || "1402591752");
    const body = await cached(`/statistics/${enc(id)}`, MATCH_DETAIL_TTL);
    res.json({ ok: true, provider: "Highlightly", matchId: id, count: rows(body).length, results: rows(body) });
  } catch (error) { sendProviderError(res, error); }
});

app.get("/api/highlightly-leagues-test", async (req, res) => {
  try {
    const country = String(req.query.country || "South Africa");
    const body = await cached(`/leagues?countryName=${enc(country)}`, LEAGUE_TTL);
    res.json({ ok: true, provider: "Highlightly", country, count: rows(body).length, results: rows(body) });
  } catch (error) { sendProviderError(res, error); }
});

// --------------------------------------------------
// LEAGUE CATALOGUE
// --------------------------------------------------

app.get("/api/leagues", async (req, res) => {
  try {
    const search = String(req.query.search || "").toLowerCase();
    const saved = CACHE.get("league-catalogue");
    let all;

    if (saved && Date.now() - saved.at < saved.ttl) {
      all = saved.data;
    } else {
      const body = await cached("/leagues?limit=100&offset=0", LEAGUE_TTL);
      all = rows(body);
      const total = Number(body?.pagination?.totalCount || all.length);
      const pageCount = Math.min(5, Math.ceil(total / 100));

      for (let page = 1; page < pageCount; page++) {
        const next = await cached(`/leagues?limit=100&offset=${page * 100}`, LEAGUE_TTL);
        all.push(...rows(next));
      }

      CACHE.set("league-catalogue", { at: Date.now(), ttl: LEAGUE_TTL, data: all });
    }

    const list = all
      .filter(item => !search || `${item.name || ""} ${item.country?.name || ""} Football`.toLowerCase().includes(search))
      .map(item => ({
        id: item.id,
        name: item.name,
        country: item.country?.name,
        type: "Football",
        season: item.seasons?.find(s => s.season === currentSeason())?.season || item.seasons?.[0]?.season || currentSeason(),
        logo: item.logo
      }))
      .filter(item => item.id && item.name);

    res.json({ provider: "Highlightly", leagues: list, count: list.length });
  } catch (error) { sendProviderError(res, error); }
});

// --------------------------------------------------
// MATCH ANALYSIS
// --------------------------------------------------

app.post("/api/analyse", async (req, res) => {
  try {
    const { home, away, leagueId, season } = req.body || {};
    if (!home || !away || !leagueId) {
      return res.status(400).json({ error: "Home team, away team and league are required." });
    }

    const [homeBody, awayBody] = await Promise.all([
      cached(`/teams?name=${enc(home)}&type=club`, TEAM_TTL),
      cached(`/teams?name=${enc(away)}&type=club`, TEAM_TTL)
    ]);

    const homeTeam = findTeam(homeBody, home);
    const awayTeam = findTeam(awayBody, away);
    if (!homeTeam?.id || !awayTeam?.id) throw new Error("Could not identify both teams. Check their spelling.");

    const [homeFormBody, awayFormBody, h2hBody] = await Promise.all([
      cached(`/last-five-games?teamId=${homeTeam.id}`, FORM_TTL),
      cached(`/last-five-games?teamId=${awayTeam.id}`, FORM_TTL),
      cached(`/head-2-head?teamIdOne=${homeTeam.id}&teamIdTwo=${awayTeam.id}`, H2H_TTL)
    ]);

    const homeForm = summarizeTeamForm(homeFormBody, homeTeam.id);
    const awayForm = summarizeTeamForm(awayFormBody, awayTeam.id);

    if (!homeForm.played || !awayForm.played) throw new Error("Insufficient recent match data for one or both teams.");

    const lambdaHome = Math.max(0.15, Math.min(4.5, (homeForm.gf + awayForm.ga) / 2));
    const lambdaAway = Math.max(0.15, Math.min(4.5, (awayForm.gf + homeForm.ga) / 2));

    function poisson(k, lambda) {
      let factorial = 1;
      for (let n = 2; n <= k; n++) factorial *= n;
      return Math.exp(-lambda) * Math.pow(lambda, k) / factorial;
    }

    let homeWin = 0;
    let draw = 0;
    let awayWin = 0;
    const scores = [];

    for (let h = 0; h <= 10; h++) {
      for (let a = 0; a <= 10; a++) {
        const p = poisson(h, lambdaHome) * poisson(a, lambdaAway);
        scores.push({ score: `${h}-${a}`, p });
        if (h > a) homeWin += p;
        else if (h === a) draw += p;
        else awayWin += p;
      }
    }

    const total = homeWin + draw + awayWin;
    homeWin /= total;
    draw /= total;
    awayWin /= total;

    const outcomes = [
      { pick: "1", name: homeTeam.name, p: homeWin },
      { pick: "X", name: "Draw", p: draw },
      { pick: "2", name: awayTeam.name, p: awayWin }
    ].sort((a, b) => b.p - a.p);

    const h2h = rows(h2hBody).map(match => {
      const score = getScore(match);
      if (!score) return null;
      return {
        date: match.date,
        home: match.homeTeam?.name,
        away: match.awayTeam?.name,
        score: `${score.home}-${score.away}`
      };
    }).filter(Boolean);

    res.json({
      provider: "Highlightly",
      retrievedAt: new Date().toISOString(),
      season: Number(season) || currentSeason(),
      fixture: null,
      teams: { home: homeTeam.name, away: awayTeam.name },
      recent: { home: homeForm, away: awayForm },
      h2h,
      injuries: { home: [], away: [] },
      model: {
        lambdaHome,
        lambdaAway,
        probabilities: { home: homeWin, draw, away: awayWin },
        pick: outcomes[0],
        scores: scores.sort((a, b) => b.p - a.p).slice(0, 8)
      },
      notes: [
        "Data provider: Highlightly.",
        "Recent form uses the latest five available matches.",
        "This research summary uses a baseline independent-Poisson model.",
        "Recent form is not adjusted for opponent strength, confirmed lineups or tactical changes.",
        "Injury information is not integrated.",
        "Probabilities are estimates, not guarantees."
      ]
    });
  } catch (error) {
    console.error("Highlightly analysis error:", error);
    sendProviderError(res, error);
  }
});

// --------------------------------------------------
// PREDICTION INTELLIGENCE ENGINE V2.0 + HOT TIP
// --------------------------------------------------

app.post("/api/predictions", async (req, res) => {
  try {
    const { home, away, leagueId, season } = req.body || {};
    if (!home || !away || !leagueId) {
      return res.status(400).json({ ok: false, error: "Home team, away team and league are required." });
    }

    const [homeBody, awayBody] = await Promise.all([
      cached(`/teams?name=${enc(home)}&type=club`, TEAM_TTL),
      cached(`/teams?name=${enc(away)}&type=club`, TEAM_TTL)
    ]);

    const homeTeam = findTeam(homeBody, home);
    const awayTeam = findTeam(awayBody, away);
    if (!homeTeam?.id || !awayTeam?.id) throw new Error("Could not identify both teams.");
    if (String(homeTeam.id) === String(awayTeam.id)) throw new Error("Home and away teams cannot be identical.");

    const [homeFormBody, awayFormBody] = await Promise.all([
      cached(`/last-five-games?teamId=${homeTeam.id}`, FORM_TTL),
      cached(`/last-five-games?teamId=${awayTeam.id}`, FORM_TTL)
    ]);

    const homeForm = summarizeTeamForm(homeFormBody, homeTeam.id, true);
    const awayForm = summarizeTeamForm(awayFormBody, awayTeam.id, true);
    if (!homeForm.played || !awayForm.played) throw new Error("Insufficient completed match data.");

    const strengthModel = buildExpectedGoals(homeForm, awayForm);
    const lambdaHome = strengthModel.lambdaHome;
    const lambdaAway = strengthModel.lambdaAway;

    function poisson(k, lambda) {
      let factorial = 1;
      for (let n = 2; n <= k; n++) factorial *= n;
      return Math.exp(-lambda) * Math.pow(lambda, k) / factorial;
    }

    const matrix = [];
    let matrixTotal = 0;

    for (let h = 0; h <= 12; h++) {
      for (let a = 0; a <= 12; a++) {
        const p = poisson(h, lambdaHome) * poisson(a, lambdaAway);
        matrix.push({ h, a, p });
        matrixTotal += p;
      }
    }

    for (const item of matrix) item.p /= matrixTotal;

    const probability = condition => matrix.reduce(
      (sum, item) => sum + (condition(item.h, item.a) ? item.p : 0), 0
    );

    const homeWin = probability((h, a) => h > a);
    const draw = probability((h, a) => h === a);
    const awayWin = probability((h, a) => h < a);

    const goalLines = [0.5, 1.5, 2.5, 3.5, 4.5];

    const overUnder = goalLines.map(line => ({
      line,
      over: round(probability((h, a) => h + a > line)),
      under: round(probability((h, a) => h + a < line))
    }));

    const bttsYes = probability((h, a) => h > 0 && a > 0);
    const bttsNo = 1 - bttsYes;

    function teamTotals(isHome) {
      return goalLines.map(line => ({
        line,
        over: round(probability((h, a) => (isHome ? h : a) > line)),
        under: round(probability((h, a) => (isHome ? h : a) < line))
      }));
    }

    const doubleChance = {
      "1X": round(homeWin + draw),
      "X2": round(draw + awayWin),
      "12": round(homeWin + awayWin)
    };

    const dnb = {
      home: {
        win: round(homeWin), push: round(draw), lose: round(awayWin),
        conditionalWinProbability: round(homeWin / (homeWin + awayWin))
      },
      away: {
        win: round(awayWin), push: round(draw), lose: round(homeWin),
        conditionalWinProbability: round(awayWin / (homeWin + awayWin))
      }
    };

    function europeanHandicap(line) {
      return {
        home: round(probability((h, a) => h + line > a)),
        draw: round(probability((h, a) => h + line === a)),
        away: round(probability((h, a) => h + line < a))
      };
    }

    const europeanHandicaps = [-2, -1, 1, 2].map(line => ({
      homeHandicap: line,
      probabilities: europeanHandicap(line)
    }));

    function asianHalfHandicap(line) {
      return {
        homeWin: round(probability((h, a) => h + line > a)),
        awayWin: round(probability((h, a) => h + line < a))
      };
    }

    const asianHandicaps = [-1.5, -0.5, 0.5, 1.5].map(line => ({
      homeHandicap: line,
      probabilities: asianHalfHandicap(line)
    }));

    const correctScores = matrix.map(item => ({
      score: `${item.h}-${item.a}`,
      probability: round(item.p)
    })).sort((a, b) => b.probability - a.probability).slice(0, 12);

    const winningMargins = {
      homeBy2OrMore: round(probability((h, a) => h - a >= 2)),
      homeByExactly1: round(probability((h, a) => h - a === 1)),
      draw: round(draw),
      awayByExactly1: round(probability((h, a) => a - h === 1)),
      awayBy2OrMore: round(probability((h, a) => a - h >= 2))
    };

    const cleanSheets = {
      home: round(probability((h, a) => a === 0)),
      away: round(probability((h, a) => h === 0))
    };

    const outcomes = [
      { selection: "Home", probability: round(homeWin) },
      { selection: "Draw", probability: round(draw) },
      { selection: "Away", probability: round(awayWin) }
    ].sort((a, b) => b.probability - a.probability);

    const warnings = [
      "This is a statistical projection, not a guaranteed result.",
      "The engine uses recency-weighted home/away scoring and concession rates with shrinkage toward neutral baselines.",
      "Opponent schedule strength is not independently measured.",
      "Generic home and away scoring baselines are used; verified league-specific averages are not yet integrated.",
      "The selected league is recorded but historical matches are not yet filtered by competition.",
      "Confirmed lineups, injuries, tactical changes and fixture verification are not integrated.",
      "Half-time, cards, corners, shots and player markets require additional data.",
      "Correct-score probabilities are calculated from the same goal model."
    ];

    if (homeForm.played < 5 || awayForm.played < 5) {
      warnings.push("One or both teams have fewer than five usable matches.");
    }

    if (strengthModel.samples.homeFallbackUsed || strengthModel.samples.awayFallbackUsed) {
      warnings.push("At least one team had no matches at its relevant venue; overall recent form was used as a fallback.");
    }

    const markets = {
      coreOutcomes: {
        oneXtwo: { home: round(homeWin), draw: round(draw), away: round(awayWin) },
        doubleChance,
        drawNoBet: dnb,
        europeanHandicaps,
        asianHandicaps
      },
      goals: {
        overUnder,
        bothTeamsToScore: { yes: round(bttsYes), no: round(bttsNo) },
        correctScores,
        homeTeamTotals: teamTotals(true),
        awayTeamTotals: teamTotals(false),
        cleanSheets,
        winningMargins
      },
      halfAndIntervals: { available: false, reason: "Half-time and event-timing data are not integrated." },
      disciplinary: { available: false, reason: "Reliable card and booking statistics are not integrated." },
      matchEvents: { available: false, reason: "Corner, shot, foul and penalty statistics are not integrated." },
      playerProps: { available: false, reason: "Player-level statistics and confirmed lineups are not integrated." }
    };

    const model = {
      method: "Recency-weighted, venue-aware Poisson with shrinkage",
      version: "2.0",
      expectedGoals: {
        home: Number(lambdaHome.toFixed(3)),
        away: Number(lambdaAway.toFixed(3))
      },
      teamStrength: strengthModel.strengths,
      sampleCoverage: strengthModel.samples,
      confidence: strengthModel.confidence,
      baselines: MODEL_BASELINES,
      outcomes: { home: round(homeWin), draw: round(draw), away: round(awayWin) },
      topOutcome: outcomes[0]
    };

    const hotTip = buildHotTip(markets, model, warnings);

    res.json({
      ok: true,
      provider: "Highlightly",
      engine: "Match Intelligence AI Strength-Adjusted Poisson v2.0 + Hot Tip",
      retrievedAt: new Date().toISOString(),
      fixture: {
        home: homeTeam.name,
        away: awayTeam.name,
        leagueId,
        season: Number(season) || currentSeason()
      },
      teams: {
        home: { id: homeTeam.id, name: homeTeam.name, logo: homeTeam.logo || null, form: homeForm },
        away: { id: awayTeam.id, name: awayTeam.name, logo: awayTeam.logo || null, form: awayForm }
      },
      model,
      markets,
      hotTip,
      warnings
    });
  } catch (error) {
    console.error("Prediction engine error:", error);
    sendProviderError(res, error);
  }
});

// --------------------------------------------------
// TEAM FORM ENDPOINT
// --------------------------------------------------

app.get("/api/team-form", async (req, res) => {
  try {
    const name = String(req.query.name || "").trim();
    if (!name) return res.status(400).json({ error: "Please provide a team name." });

    const teamBody = await cached(`/teams?name=${enc(name)}&type=club`, TEAM_TTL);
    const team = findTeam(teamBody, name);
    if (!team?.id) return res.status(404).json({ error: "Team not found. Check the spelling." });

    const body = await cached(`/last-five-games?teamId=${team.id}`, FORM_TTL);
    const form = summarizeTeamForm(body, team.id, true);
    if (!form.played) return res.status(404).json({ error: "No completed recent matches were found for this team." });

    res.json({
      ok: true,
      provider: "Highlightly",
      team: { id: team.id, name: team.name, logo: team.logo || null },
      statistics: {
        played: form.played,
        wins: form.wins,
        draws: form.draws,
        losses: form.losses,
        goalsScored: form.goalsScored,
        goalsConceded: form.goalsConceded,
        averageScored: Number(form.averageScored.toFixed(2)),
        averageConceded: Number(form.averageConceded.toFixed(2))
      },
      fixtures: form.fixtures
    });
  } catch (error) {
    sendProviderError(res, error);
  }
});

// --------------------------------------------------
// ERROR HANDLER + START
// --------------------------------------------------

app.use((error, req, res, next) => {
  console.error("Unhandled server error:", error);
  if (res.headersSent) return next(error);
  res.status(500).json({ ok: false, error: "An unexpected server error occurred." });
});

app.listen(PORT, () => {
  console.log(`Match Intelligence AI running on port ${PORT}`);
});
