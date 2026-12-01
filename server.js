import predictionHistoryRouter from './src/routes/prediction-history.js';
import backtestingRouter from './src/routes/backtesting.js';
import predictionHistoryRouter from './src/routes/prediction-history.js';
import express from "express";
import dotenv from "dotenv";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { saveResearchPrediction } from "./src/database/research-ledger.js";

dotenv.config();

const app = express();
app.use('/api/backtesting', backtestingRouter);
const PORT = Number(process.env.PORT || 3000);
const HIGHLIGHTLY_KEY = process.env.HIGHLIGHTLY_API_KEY;
const HIGHLIGHTLY_BASE = "https://soccer.highlightly.net";
const API_FOOTBALL_KEY = process.env.API_FOOTBALL_KEY;
const TIMEZONE = "Africa/Nairobi";
const __dirname = path.dirname(fileURLToPath(import.meta.url));

app.disable("x-powered-by");

app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "Origin, Content-Type, Accept, Authorization");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");

  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

app.use(express.json({ limit: "1mb" }));
app.use(express.static(path.join(__dirname, "public")));

const enc = encodeURIComponent;
const arr = v => Array.isArray(v) ? v : [];
const rows = b => Array.isArray(b) ? b : Array.isArray(b?.data) ? b.data : [];
const first = b => Array.isArray(b) ? b[0] : Array.isArray(b?.data) ? b.data[0] : b?.data || b;

const clamp = (v, min, max) => Math.max(min, Math.min(max, v));
const round = v => Number((v * 100).toFixed(2));
const now = () => new Date().toISOString();

function currentSeason() {
  const d = new Date();
  return d.getUTCMonth() < 6 ? d.getUTCFullYear() - 1 : d.getUTCFullYear();
}

function localDate() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: TIMEZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).format(new Date());
}

function validDate(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(s || ""))) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return Number.isFinite(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

function httpError(message, status = 400, code = "REQUEST_ERROR") {
  const e = new Error(message);
  e.status = status;
  e.code = code;
  return e;
}

// Provider cache: identical requests share one promise; stale data is retained on outages.
const CACHE = new Map();
const IN_FLIGHT = new Map();

const TTL = {
  default: 60 * 60e3,
  team: 12 * 60 * 60e3,
  form: 30 * 60e3,
  h2h: 6 * 60 * 60e3,
  league: 12 * 60 * 60e3,
  fixture: 2 * 60e3,
  detail: 6 * 60 * 60e3
};

let providerBlockedUntil = 0;
let providerBlockReason = null;
let lastProviderSuccessAt = null;
let lastProviderErrorAt = null;
let providerRequests = 0;

function cacheStatus() {
  let fresh = 0;
  let stale = 0;

  for (const x of CACHE.values()) {
    Date.now() - x.at <= x.ttl ? fresh++ : stale++;
  }

  return {
    entries: CACHE.size,
    freshEntries: fresh,
    staleEntries: stale,
    inFlightRequests: IN_FLIGHT.size,
    providerRequests,
    providerBlocked: Date.now() < providerBlockedUntil,
    providerBlockedUntil: providerBlockedUntil
      ? new Date(providerBlockedUntil).toISOString()
      : null,
    providerBlockReason,
    lastProviderSuccessAt,
    lastProviderErrorAt
  };
}

function retryAfterMs(r) {
  const v = r.headers.get("retry-after");
  if (!v) return 0;

  const n = Number(v);
  if (Number.isFinite(n) && n > 0) return n * 1000;

  const d = Date.parse(v);
  return Number.isFinite(d) ? Math.max(0, d - Date.now()) : 0;
}

async function highlightly(urlPath) {
  if (!HIGHLIGHTLY_KEY) {
    throw httpError(
      "Highlightly API key is missing. Add HIGHLIGHTLY_API_KEY in Render environment variables.",
      503,
      "CONFIGURATION"
    );
  }

  if (Date.now() < providerBlockedUntil) {
    throw httpError(
      `Highlightly requests are paused after a rate-limit response until ${new Date(providerBlockedUntil).toLocaleString()}.`,
      429,
      "PROVIDER_BLOCKED"
    );
  }

  providerRequests++;

  let response;

  try {
    response = await fetch(`${HIGHLIGHTLY_BASE}${urlPath}`, {
      headers: { "x-rapidapi-key": HIGHLIGHTLY_KEY },
      signal: AbortSignal.timeout(15000)
    });
  } catch (e) {
    lastProviderErrorAt = now();
    throw httpError(`Could not reach Highlightly: ${e.message}`, 502, "PROVIDER_NETWORK");
  }

  const raw = await response.text();
  let body;

  try {
    body = raw ? JSON.parse(raw) : {};
  } catch {
    body = { message: raw || "Unreadable provider response" };
  }

  if (!response.ok) {
    const message = String(body?.message || body?.error || `Provider HTTP ${response.status}`);
    lastProviderErrorAt = now();

    if (response.status === 429) {
      providerBlockedUntil = Date.now() + Math.max(retryAfterMs(response), 24 * 60 * 60e3);
      providerBlockReason = message;
    }

    throw httpError(
      `Highlightly error ${response.status}: ${message}`,
      response.status === 429 ? 429 : response.status >= 500 ? 502 : response.status,
      "PROVIDER_ERROR"
    );
  }

  lastProviderSuccessAt = now();
  return body;
}

async function cached(urlPath, ttl = TTL.default) {
  const key = urlPath;
  const saved = CACHE.get(key);

  if (saved && Date.now() - saved.at < saved.ttl) return saved.data;
  if (IN_FLIGHT.has(key)) return IN_FLIGHT.get(key);

  const task = (async () => {
    try {
      const data = await highlightly(key);
      CACHE.set(key, { at: Date.now(), ttl, data });
      return data;
    } catch (e) {
      if (saved) {
        console.warn(`Serving stale provider cache for ${key}: ${e.message}`);
        return saved.data;
      }
      throw e;
    } finally {
      IN_FLIGHT.delete(key);
    }
  })();

  IN_FLIGHT.set(key, task);
  return task;
}

function sendError(res, e) {
  const status = Number(e.status) || 500;

  res.status(status).json({
    ok: false,
    error: e.message || "Unexpected server error",
    code: e.code || "SERVER_ERROR",
    provider: e.code?.startsWith("PROVIDER") || e.status === 429
      ? "Highlightly"
      : undefined,
    rateLimited: status === 429 || e.code === "PROVIDER_BLOCKED"
  });
}

function scoreOf(m) {
  const candidates = [
    m?.state?.score?.current,
    m?.score?.current,
    m?.score,
    m?.result?.score
  ];

  for (const v of candidates) {
    if (typeof v === "string") {
      const x = v.match(/(\d+)\s*[-–:]\s*(\d+)/);
      if (x) return { home: +x[1], away: +x[2] };
    }

    if (v && typeof v === "object") {
      const h = v.home ?? v.homeScore ?? v.homeTeam;
      const a = v.away ?? v.awayScore ?? v.awayTeam;

      if (Number.isFinite(Number(h)) && Number.isFinite(Number(a))) {
        return { home: +h, away: +a };
      }
    }
  }

  return null;
}

function normalizeMatch(m, detail = null) {
  const venue = detail?.venue || m?.venue || null;
  const s = m?.state || {};

  return {
    id: m?.id,
    date: m?.date || null,
    timezone: TIMEZONE,
    homeTeam: {
      id: m?.homeTeam?.id,
      name: m?.homeTeam?.name || "Home team",
      logo: m?.homeTeam?.logo || null
    },
    awayTeam: {
      id: m?.awayTeam?.id,
      name: m?.awayTeam?.name || "Away team",
      logo: m?.awayTeam?.logo || null
    },
    league: {
      id: m?.league?.id,
      name: m?.league?.name || "Competition",
      logo: m?.league?.logo || null,
      season: m?.league?.season || null
    },
    status: {
      description: s.description || "Unknown",
      short: s.short || null,
      clock: s.clock ?? null,
      score: s.score?.current || null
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

function normalizeTeamName(v) {
  return String(v || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\b(football club|fc|cf|afc|sc)\b/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
}

function findTeam(body, name) {
  const teams = rows(body).filter(t => t?.id && t?.name);
  const target = normalizeTeamName(name);

  if (!target) return null;

  const exact = teams.find(t => normalizeTeamName(t.name) === target);
  if (exact) return exact;

  const aliases = {
    "man utd": "manchester united",
    "man united": "manchester united",
    "man city": "manchester city",
    "spurs": "tottenham hotspur",
    "athletico madrid": "atletico madrid",
    "psg": "paris saint germain",
    "inter": "internazionale",
    "bayern": "bayern munich"
  };

  const wanted = aliases[target] || target;

  const ranked = teams.map(team => {
    const n = normalizeTeamName(team.name);
    const a = wanted.split(" ");
    const b = n.split(" ");
    const overlap = a.filter(x => b.includes(x)).length;

    return {
      team,
      score: overlap / Math.max(a.length, b.length)
    };
  }).sort((a, b) => b.score - a.score);

  if (
    !ranked.length ||
    ranked[0].score < 0.8 ||
    (ranked[1] && ranked[0].score - ranked[1].score < 0.08)
  ) {
    return null;
  }

  return ranked[0].team;
}

function summarizeForm(body, teamId, detailed = false) {
  let gf = 0;
  let ga = 0;
  let wins = 0;
  let draws = 0;
  let losses = 0;

  const fixtures = [];

  for (const m of rows(body)) {
    const s = scoreOf(m);
    if (!s) continue;

    const home = String(m.homeTeam?.id) === String(teamId);
    const away = String(m.awayTeam?.id) === String(teamId);

    if (!home && !away) continue;

    const scored = home ? s.home : s.away;
    const conceded = home ? s.away : s.home;
    const result = scored > conceded ? "W" : scored === conceded ? "D" : "L";

    gf += scored;
    ga += conceded;

    if (result === "W") wins++;
    else if (result === "D") draws++;
    else losses++;

    fixtures.push({
      date: m.date || null,
      home: m.homeTeam?.name || "Home",
      away: m.awayTeam?.name || "Away",
      opponent: home ? m.awayTeam?.name : m.homeTeam?.name,
      opponentId: home ? m.awayTeam?.id : m.homeTeam?.id,
      isHome: home,
      goalsFor: scored,
      goalsAgainst: conceded,
      score: `${s.home}-${s.away}`,
      ...(detailed ? { result } : {})
    });
  }

  fixtures.sort(
    (a, b) => (Date.parse(b.date || "") || 0) - (Date.parse(a.date || "") || 0)
  );

  const played = fixtures.length;

  return detailed
    ? {
        played,
        goalsScored: gf,
        goalsConceded: ga,
        wins,
        draws,
        losses,
        fixtures,
        averageScored: played ? gf / played : 0,
        averageConceded: played ? ga / played : 0
      }
    : {
        played,
        gf: played ? gf / played : 1.2,
        ga: played ? ga / played : 1.2,
        wins,
        draws,
        losses,
        fixtures
      };
}

function poisson(k, l) {
  let f = 1;
  for (let i = 2; i <= k; i++) f *= i;
  return Math.exp(-l) * Math.pow(l, k) / f;
}

const BASE = { homeGoals: 1.45, awayGoals: 1.15 };
const PRIOR = 2.5;

function venueRates(form, isHome, baseline) {
  const venue = form.fixtures.filter(x => x.isHome === isHome);
  const selected = venue.length ? venue : form.fixtures;

  let w = 0;
  let s = 0;
  let c = 0;

  selected.forEach((m, i) => {
    const weight = Math.pow(0.82, i);
    w += weight;
    s += m.goalsFor * weight;
    c += m.goalsAgainst * weight;
  });

  const d = w + PRIOR;

  return {
    matches: venue.length,
    effectiveMatches: +w.toFixed(2),
    scored: (s + baseline * PRIOR) / d,
    conceded: (c + baseline * PRIOR) / d,
    fallback: !venue.length
  };
}

function buildModel(hf, af) {
  const h = venueRates(hf, true, BASE.homeGoals);
  const hd = venueRates(hf, true, BASE.awayGoals);
  const a = venueRates(af, false, BASE.awayGoals);
  const ad = venueRates(af, false, BASE.homeGoals);

  const ha = h.scored / BASE.homeGoals;
  const adw = ad.conceded / BASE.homeGoals;
  const aa = a.scored / BASE.awayGoals;
  const hdw = hd.conceded / BASE.awayGoals;

  const lh = clamp(BASE.homeGoals * Math.sqrt(ha * adw), 0.2, 4.8);
  const la = clamp(BASE.awayGoals * Math.sqrt(aa * hdw), 0.2, 4.8);

  return {
    lh,
    la,
    strengths: {
      homeAttack: +ha.toFixed(3),
      homeDefenceWeakness: +(hd.conceded / BASE.awayGoals).toFixed(3),
      awayAttack: +aa.toFixed(3),
      awayDefenceWeakness: +adw.toFixed(3)
    },
    samples: {
      homeTeamHomeMatches: h.matches,
      homeTeamAwayMatches: hd.matches,
      awayTeamHomeMatches: ad.matches,
      awayTeamAwayMatches: a.matches,
      homeFallbackUsed: h.fallback,
      awayFallbackUsed: a.fallback
    }
  };
}

function daysSince(value) {
  const t = Date.parse(value || "");
  return Number.isFinite(t) ? Math.max(0, (Date.now() - t) / 86400000) : null;
}

function buildEvidenceCoverage(hf, af, h2h, fixture) {
  const homeRecent = hf.fixtures[0]?.date;
  const awayRecent = af.fixtures[0]?.date;

  const recentPoints = [homeRecent, awayRecent].reduce((n, d) => {
    const age = daysSince(d);
    return n + (age === null ? 0 : age <= 45 ? 5 : age <= 90 ? 3 : 0);
  }, 0);

  const breakdown = {
    recentFormSamples: Math.min(hf.played, 5) * 3 + Math.min(af.played, 5) * 3,
    venueSpecificSamples:
      Math.min(hf.fixtures.filter(x => x.isHome).length, 5) * 3 +
      Math.min(af.fixtures.filter(x => !x.isHome).length, 5) * 3,
    headToHeadContext: Math.min(h2h.length, 5) * 2,
    recency: recentPoints,
    fixtureMetadata:
      (fixture.id ? 3 : 0) +
      (fixture.date ? 3 : 0) +
      (fixture.leagueId ? 2 : 0) +
      (fixture.leagueName ? 2 : 0),
    teamIdentification: 10
  };

  const score = Object.values(breakdown).reduce((a, b) => a + b, 0);
  const label = score >= 80 ? "Broad" : score >= 60 ? "Moderate" : "Limited";

  return {
    score,
    label,
    breakdown,
    maximum: 100,
    interpretation:
      "Rule-based evidence completeness index. It measures retrieved evidence coverage only; it is not model confidence, probability accuracy or a historical hit rate.",
    recency: {
      homeLastMatch: homeRecent || null,
      awayLastMatch: awayRecent || null
    }
  };
}

function outcomeProbabilities(lh, la) {
  const matrix = createMatrix(lh, la);
  const sum = fn => matrix.reduce((n, x) => n + (fn(x.h, x.a) ? x.p : 0), 0);

  return {
    home: round(sum((h, a) => h > a)),
    draw: round(sum((h, a) => h === a)),
    away: round(sum((h, a) => h < a))
  };
}

function buildSensitivity(lh, la) {
  const scenarios = [];

  for (const hf of [0.9, 1.1]) {
    for (const af of [0.9, 1.1]) {
      scenarios.push(
        outcomeProbabilities(
          clamp(lh * hf, 0.2, 4.8),
          clamp(la * af, 0.2, 4.8)
        )
      );
    }
  }

  const keys = ["home", "draw", "away"];
  const ranges = {};

  for (const k of keys) {
    const values = scenarios.map(x => x[k]);
    ranges[k] = {
      min: Math.min(...values),
      max: Math.max(...values)
    };
  }

  return {
    method: "Four-corner stress test with each expected-goals input shifted by ±10%",
    ranges,
    scenarioCount: 4,
    interpretation:
      "These are scenario ranges, not statistical confidence intervals and not calibrated probability bounds."
  };
}

function createMatrix(lh, la) {
  const m = [];
  let total = 0;

  for (let h = 0; h <= 14; h++) {
    for (let a = 0; a <= 14; a++) {
      const p = poisson(h, lh) * poisson(a, la);
      m.push({ h, a, p });
      total += p;
    }
  }

  m.forEach(x => x.p /= total);
  return m;
}

function buildMarkets(matrix) {
  const prob = fn => matrix.reduce((s, x) => s + (fn(x.h, x.a) ? x.p : 0), 0);

  const hw = prob((h, a) => h > a);
  const dr = prob((h, a) => h === a);
  const aw = prob((h, a) => h < a);

  const lines = [0.5, 1.5, 2.5, 3.5, 4.5];

  const overUnder = lines.map(line => ({
    line,
    over: round(prob((h, a) => h + a > line)),
    under: round(prob((h, a) => h + a < line))
  }));

  const teamTotals = home => lines.map(line => ({
    line,
    over: round(prob((h, a) => (home ? h : a) > line)),
    under: round(prob((h, a) => (home ? h : a) < line))
  }));

  const euro = [-2, -1, 1, 2].map(line => ({
    homeHandicap: line,
    probabilities: {
      home: round(prob((h, a) => h + line > a)),
      draw: round(prob((h, a) => h + line === a)),
      away: round(prob((h, a) => h + line < a))
    }
  }));

  const asian = [-1.5, -0.5, 0.5, 1.5].map(line => ({
    homeHandicap: line,
    probabilities: {
      homeWin: round(prob((h, a) => h + line > a)),
      awayWin: round(prob((h, a) => h + line < a))
    }
  }));

  const scores = matrix
    .map(x => ({ score: `${x.h}-${x.a}`, probability: round(x.p) }))
    .sort((a, b) => b.probability - a.probability)
    .slice(0, 12);

  return {
    prob,
    hw,
    dr,
    aw,

    coreOutcomes: {
      oneXtwo: {
        home: round(hw),
        draw: round(dr),
        away: round(aw)
      },

      doubleChance: {
        "1X": round(hw + dr),
        X2: round(aw + dr),
        "12": round(hw + aw)
      },

      drawNoBet: {
        home: {
          win: round(hw),
          push: round(dr),
          lose: round(aw),
          conditionalWinProbability: round(hw / (hw + aw))
        },
        away: {
          win: round(aw),
          push: round(dr),
          lose: round(hw),
          conditionalWinProbability: round(aw / (hw + aw))
        }
      },

      europeanHandicaps: euro,
      asianHandicaps: asian
    },

    goals: {
      overUnder,

      bothTeamsToScore: {
        yes: round(prob((h, a) => h > 0 && a > 0)),
        no: round(prob((h, a) => h === 0 || a === 0))
      },

      correctScores: scores,
      homeTeamTotals: teamTotals(true),
      awayTeamTotals: teamTotals(false),

      cleanSheets: {
        home: round(prob((h, a) => a === 0)),
        away: round(prob((h, a) => h === 0))
      },

      winningMargins: {
        homeBy2OrMore: round(prob((h, a) => h - a >= 2)),
        homeByExactly1: round(prob((h, a) => h - a === 1)),
        draw: round(dr),
        awayByExactly1: round(prob((h, a) => a - h === 1)),
        awayBy2OrMore: round(prob((h, a) => a - h >= 2))
      }
    },

    halfAndIntervals: {
      available: false,
      reason: "Half-time and event-timing data are not integrated."
    },

    disciplinary: {
      available: false,
      reason: "Reliable card and booking statistics are not integrated."
    },

    matchEvents: {
      available: false,
      reason: "Corner, shot, foul and penalty statistics are not integrated."
    },

    playerProps: {
      available: false,
      reason: "Player-level statistics and confirmed lineups are not integrated."
    }
  };
}

function hotTip(markets, model, warnings, homePlayed, awayPlayed) {
  const g = markets.goals;
  const c = markets.coreOutcomes;
  const candidates = [];

  const add = (selection, p, market) => {
    if (Number.isFinite(p)) candidates.push({ selection, probability: p, market });
  };

  add("Home or Draw (1X)", c.doubleChance["1X"], "Double Chance");
  add("Draw or Away (X2)", c.doubleChance.X2, "Double Chance");
  add("Home or Away (12)", c.doubleChance["12"], "Double Chance");

  for (const x of g.overUnder.filter(x => [1.5, 2.5, 3.5].includes(x.line))) {
    add(`Over ${x.line} Goals`, x.over, "Goals");
    add(`Under ${x.line} Goals`, x.under, "Goals");
  }

  add("Both Teams to Score — Yes", g.bothTeamsToScore.yes, "BTTS");
  add("Both Teams to Score — No", g.bothTeamsToScore.no, "BTTS");

  candidates.sort((a, b) => b.probability - a.probability);

  const best = candidates[0];
  const coverage = model.evidenceCoverage.score;

  if (
    !best ||
    best.probability < 75 ||
    coverage < 60 ||
    homePlayed < 4 ||
    awayPlayed < 4
  ) {
    return {
      available: false,
      selection: null,
      probability: null,
      confidence: "Not qualified",
      message:
        "No projection passed both the probability threshold and minimum evidence requirements. No tip is forced."
    };
  }

  return {
    available: true,
    ...best,
    probability: +best.probability.toFixed(1),
    confidence: model.evidenceCoverage.label,
    message:
      "Highest qualifying model projection, not a proven hit rate or value bet.",
    warnings: warnings.slice(0, 3)
  };
}

function parseFixtureContext(body) {
  const f = body?.fixture && typeof body.fixture === "object"
    ? body.fixture
    : {};

  return {
    id: f.id ? String(f.id) : null,
    date: f.date || null,
    kickoff: f.kickoff || f.date || null,
    leagueId: String(body.leagueId || f.leagueId || "") || null,
    venue: f.venue || null,
    venueCity: f.venueCity || null,
    leagueName: f.leagueName || null,
    home: f.home || null,
    away: f.away || null
  };
}

async function teamResearch(name) {
  const body = await cached(
    `/teams?name=${enc(name)}&type=club`,
    TTL.team
  );

  const team = findTeam(body, name);

  if (!team?.id) {
    throw httpError(
      `Could not confidently identify team “${name}”. Check its official name or spelling.`,
      422,
      "TEAM_NOT_FOUND"
    );
  }

  const formBody = await cached(
    `/last-five-games?teamId=${enc(team.id)}`,
    TTL.form
  );

  const form = summarizeForm(formBody, team.id, true);

  if (!form.played) {
    throw httpError(
      `No completed recent match data was returned for ${team.name}.`,
      422,
      "FORM_UNAVAILABLE"
    );
  }

  return { team, form };
}

// Main research pipeline with PostgreSQL prediction storage.
async function runResearch(body) {
  const home = String(body.home || "").trim();
  const away = String(body.away || "").trim();
  const leagueId = String(body.leagueId || "").trim();

  if (!home || !away || !leagueId) {
    throw httpError("Home team, away team and competition are required.");
  }

  if (normalizeTeamName(home) === normalizeTeamName(away)) {
    throw httpError("Home and away teams must be different.");
  }

  const [h, a] = await Promise.all([
    teamResearch(home),
    teamResearch(away)
  ]);

  if (String(h.team.id) === String(a.team.id)) {
    throw httpError("The selected names resolve to the same team.");
  }

  const fixtureContext = parseFixtureContext(body);

  const h2hBody = await cached(
    `/head-2-head?teamIdOne=${enc(h.team.id)}&teamIdTwo=${enc(a.team.id)}`,
    TTL.h2h
  ).catch(e => {
    console.warn("H2H unavailable:", e.message);
    return null;
  });

  const h2h = rows(h2hBody)
    .map(m => {
      const s = scoreOf(m);

      return s
        ? {
            date: m.date || null,
            home: m.homeTeam?.name,
            away: m.awayTeam?.name,
            score: `${s.home}-${s.away}`
          }
        : null;
    })
    .filter(Boolean);

  const modelBase = buildModel(h.form, a.form);
  const matrix = createMatrix(modelBase.lh, modelBase.la);
  const markets = buildMarkets(matrix);

  const evidenceCoverage = buildEvidenceCoverage(
    h.form,
    a.form,
    h2h,
    fixtureContext
  );

  const sensitivity = buildSensitivity(modelBase.lh, modelBase.la);

  const neutral = buildMarkets(
    createMatrix(BASE.homeGoals, BASE.awayGoals)
  );

  const warnings = [
    "Probabilities are statistical estimates, not guarantees.",
    "Version 3.0 adds an evidence-completeness index and expected-goals sensitivity test; neither is a historical accuracy measure.",
    "Recent form uses the provider's latest completed matches and is not independently filtered by selected competition or season.",
    "Opponent strength, confirmed lineups, injuries, suspensions and tactical changes are not modelled.",
    "Generic home and away goal baselines are used; verified competition-specific averages are not integrated.",
    "No historical backtest or probability calibration is currently available; accuracy is unknown.",
    "The selected competition and fixture details are recorded as context; they do not change the model's goal rates."
  ];

  if (h.form.played < 5 || a.form.played < 5) {
    warnings.push("One or both teams have fewer than five usable recent matches.");
  }

  if (modelBase.samples.homeFallbackUsed || modelBase.samples.awayFallbackUsed) {
    warnings.push(
      "At least one relevant venue sample was unavailable; overall recent matches were used as fallback."
    );
  }

  if (
    modelBase.samples.homeTeamHomeMatches < 3 ||
    modelBase.samples.awayTeamAwayMatches < 3
  ) {
    warnings.push(
      "Venue-specific samples are small; shrinkage reduces but does not eliminate this uncertainty."
    );
  }

  if (!h2hBody) {
    warnings.push(
      "Head-to-head data could not be retrieved; H2H is contextual and is not used by the model."
    );
  }

  const model = {
    method: "Recency-weighted, venue-aware independent Poisson with shrinkage",
    version: "3.0",

    expectedGoals: {
      home: +modelBase.lh.toFixed(3),
      away: +modelBase.la.toFixed(3)
    },

    teamStrength: modelBase.strengths,
    sampleCoverage: modelBase.samples,
    evidenceCoverage,

    confidence: {
      score: evidenceCoverage.score,
      label: evidenceCoverage.label,
      explanation: evidenceCoverage.interpretation
    },

    sensitivity,

    benchmark: {
      name: "Neutral generic-goal baseline",
      expectedGoals: {
        home: BASE.homeGoals,
        away: BASE.awayGoals
      },
      outcomes: neutral.coreOutcomes.oneXtwo
    },

    baselines: BASE,

    outcomes: {
      home: markets.coreOutcomes.oneXtwo.home,
      draw: markets.coreOutcomes.oneXtwo.draw,
      away: markets.coreOutcomes.oneXtwo.away
    },

    topOutcome: [
      {
        selection: "Home",
        probability: markets.coreOutcomes.oneXtwo.home
      },
      {
        selection: "Draw",
        probability: markets.coreOutcomes.oneXtwo.draw
      },
      {
        selection: "Away",
        probability: markets.coreOutcomes.oneXtwo.away
      }
    ].sort((x, y) => y.probability - x.probability)[0]
  };

  const hot = hotTip(
    markets,
    model,
    warnings,
    h.form.played,
    a.form.played
  );

  const selected = {
    ...fixtureContext,
    home: h.team.name,
    away: a.team.name,
    leagueId,
    leagueName: fixtureContext.leagueName || null,
    season: Number(body.season) || currentSeason()
  };

  const research = {
    ok: true,
    provider: "Highlightly",
    engine: "Match Intelligence AI Evidence-First Poisson v3.0",
    retrievedAt: now(),

    fixture: selected,

    teams: {
      home: {
        id: h.team.id,
        name: h.team.name,
        logo: h.team.logo || null,
        form: h.form
      },
      away: {
        id: a.team.id,
        name: a.team.name,
        logo: a.team.logo || null,
        form: a.form
      }
    },

    recent: {
      home: h.form,
      away: a.form
    },

    h2h,

    injuries: {
      available: false,
      home: [],
      away: [],
      reason: "Injury and suspension feeds are not connected."
    },

    model,
    markets,
    hotTip: hot,
    warnings
  };

  // Persist the forecast without allowing database failure
  // to break the existing V3.0 research response.
  try {
    const saved = await saveResearchPrediction(research);

    research.persistence = {
      saved: true,
      predictionId: saved.id,
      predictedAt: saved.predicted_at
    };
  } catch (error) {
    console.error("Prediction ledger save failed:", error);

    research.persistence = {
      saved: false,
      reason: "Prediction could not be saved to the database."
    };
  }

  return research;
}

// Health and cache diagnostics (no provider call).
app.get("/api/health", (req, res) => {
  const c = cacheStatus();

  res.json({
    ok: true,
    configured: !!HIGHLIGHTLY_KEY,
    provider: "Highlightly",
    highlightlyConfigured: !!HIGHLIGHTLY_KEY,
    apiFootballConfigured: !!API_FOOTBALL_KEY,
    apiFootballIntegrated: false,
    cache: c,
    engineVersion: "3.0",
    status: c.providerBlocked
      ? "provider_rate_limited"
      : HIGHLIGHTLY_KEY
        ? "online"
        : "missing_api_key"
  });
});

app.get("/api/cache", (req, res) => {
  res.json({
    ok: true,
    provider: "Highlightly",
    cache: cacheStatus()
  });
});

app.get("/api/fixtures", async (req, res) => {
  try {
    const date = String(req.query.date || localDate());

    if (!validDate(date)) {
      throw httpError("Use a real calendar date in YYYY-MM-DD format.");
    }

    const limit = clamp(Number.parseInt(req.query.limit, 10) || 20, 1, 50);
    const leagueId = String(req.query.leagueId || "").trim();

    const p = new URLSearchParams({
      date,
      timezone: TIMEZONE,
      limit: String(limit),
      offset: "0"
    });

    if (leagueId) p.set("leagueId", leagueId);

    const body = await cached(`/matches?${p}`, TTL.fixture);
    const fixtures = rows(body)
      .filter(x => x?.id)
      .map(x => normalizeMatch(x));

    res.json({
      ok: true,
      provider: "Highlightly",
      date,
      timezone: TIMEZONE,
      count: fixtures.length,
      totalCount: body?.pagination?.totalCount ?? fixtures.length,
      venueEnriched: 0,
      detailPolicy:
        "Fixture lists do not trigger individual match-detail calls. Details are fetched only when requested.",
      fixtures
    });
  } catch (e) {
    sendError(res, e);
  }
});

app.get("/api/fixtures/:id", async (req, res) => {
  try {
    const id = String(req.params.id || "");

    if (!/^\d+$/.test(id)) {
      throw httpError("Invalid match ID.");
    }

    const body = await cached(`/matches/${enc(id)}`, TTL.detail);
    const detail = first(body);

    if (!detail) {
      throw httpError("Match details were not returned.", 404);
    }

    res.json({
      ok: true,
      provider: "Highlightly",
      fixture: normalizeMatch(detail, detail)
    });
  } catch (e) {
    sendError(res, e);
  }
});

app.get("/api/leagues", async (req, res) => {
  try {
    const search = String(req.query.search || "").trim().toLowerCase();

    const body = await cached("/leagues?limit=100&offset=0", TTL.league);

    const list = rows(body)
      .filter(x =>
        !search ||
        `${x.name || ""} ${x.country?.name || ""}`.toLowerCase().includes(search)
      )
      .map(x => ({
        id: x.id,
        name: x.name,
        country: x.country?.name || "International",
        type: "Football",
        season:
          x.seasons?.find(s => s.season === currentSeason())?.season ||
          x.seasons?.[0]?.season ||
          currentSeason(),
        logo: x.logo || null
      }))
      .filter(x => x.id && x.name);

    res.json({
      ok: true,
      provider: "Highlightly",
      leagues: list,
      count: list.length,
      totalCount: body?.pagination?.totalCount ?? list.length,
      loadedPages: 1,
      notice:
        "The first 100 competitions are cached. Search is performed locally against this returned catalogue."
    });
  } catch (e) {
    sendError(res, e);
  }
});

app.get("/api/teams/search", async (req, res) => {
  try {
    const q = String(req.query.q || "").trim();

    if (q.length < 2) {
      throw httpError("Enter at least two characters.");
    }

    const body = await cached(
      `/teams?name=${enc(q)}&type=club`,
      TTL.team
    );

    res.json({
      ok: true,
      teams: rows(body)
        .filter(t => t?.id && t?.name)
        .slice(0, 20)
        .map(t => ({
          id: t.id,
          name: t.name,
          logo: t.logo || null
        }))
    });
  } catch (e) {
    sendError(res, e);
  }
});

// Unified research pipeline. Legacy routes remain compatible.
app.post("/api/research", async (req, res) => {
  try {
    res.json(await runResearch(req.body || {}));
  } catch (e) {
    console.error("Research error:", e);
    sendError(res, e);
  }
});

app.post("/api/analyse", async (req, res) => {
  try {
    const d = await runResearch(req.body || {});

    res.json({
      provider: d.provider,
      retrievedAt: d.retrievedAt,
      season: d.fixture.season,
      fixture: d.fixture,
      teams: {
        home: d.teams.home.name,
        away: d.teams.away.name
      },
      recent: d.recent,
      h2h: d.h2h,
      injuries: d.injuries,

      model: {
        lambdaHome: d.model.expectedGoals.home,
        lambdaAway: d.model.expectedGoals.away,
        probabilities: {
          home: d.model.outcomes.home / 100,
          draw: d.model.outcomes.draw / 100,
          away: d.model.outcomes.away / 100
        },
        pick: d.model.topOutcome,
        scores: d.markets.goals.correctScores.slice(0, 8)
      },

      notes: d.warnings,
      persistence: d.persistence
    });
  } catch (e) {
    sendError(res, e);
  }
});

app.post("/api/predictions", async (req, res) => {
  try {
    const d = await runResearch(req.body || {});

    res.json({
      ...d,
      fixture: {
        ...d.fixture,
        home: d.teams.home.name,
        away: d.teams.away.name
      }
    });
  } catch (e) {
    sendError(res, e);
  }
});

app.get("/api/team-form", async (req, res) => {
  try {
    const name = String(req.query.name || "").trim();

    if (!name) {
      throw httpError("Please provide a team name.");
    }

    const body = await cached(
      `/teams?name=${enc(name)}&type=club`,
      TTL.team
    );

    const team = findTeam(body, name);

    if (!team?.id) {
      throw httpError("Team not found. Check the spelling.", 404, "TEAM_NOT_FOUND");
    }

    const fb = await cached(
      `/last-five-games?teamId=${enc(team.id)}`,
      TTL.form
    );

    const form = summarizeForm(fb, team.id, true);

    if (!form.played) {
      throw httpError("No completed recent matches were found.", 404, "FORM_UNAVAILABLE");
    }

    res.json({
      ok: true,
      provider: "Highlightly",

      team: {
        id: team.id,
        name: team.name,
        logo: team.logo || null
      },

      statistics: {
        played: form.played,
        wins: form.wins,
        draws: form.draws,
        losses: form.losses,
        goalsScored: form.goalsScored,
        goalsConceded: form.goalsConceded,
        averageScored: +form.averageScored.toFixed(2),
        averageConceded: +form.averageConceded.toFixed(2)
      },

      fixtures: form.fixtures
    });
  } catch (e) {
    sendError(res, e);
  }
});

// Backward-compatible diagnostics, intentionally not called by the dashboard.
const diagnostics = {
  "/api/highlightly-test": () =>
    cached("/events/1403751665", TTL.detail),

  "/api/highlightly-match-test": q =>
    cached(`/matches/${enc(q.matchId || "1402591752")}`, TTL.detail),

  "/api/highlightly-statistics-test": q =>
    cached(`/statistics/${enc(q.matchId || "1402591752")}`, TTL.detail),

  "/api/highlightly-team-test": q =>
    cached(
      `/teams?name=${enc(q.name || "Orlando Pirates")}&type=club`,
      TTL.team
    ),

  "/api/highlightly-form-test": q =>
    cached(`/last-five-games?teamId=${enc(q.teamId || "2298484")}`, TTL.form),

  "/api/highlightly-h2h-test": q =>
    cached(
      `/head-2-head?teamIdOne=${enc(q.teamIdOne || "2298484")}&teamIdTwo=${enc(q.teamIdTwo || "13222771")}`,
      TTL.h2h
    ),

  "/api/highlightly-leagues-test": q =>
    cached(
      `/leagues?countryName=${enc(q.country || "South Africa")}`,
      TTL.league
    )
};

for (const [route, fn] of Object.entries(diagnostics)) {
  app.get(route, async (req, res) => {
    try {
      const data = await fn(req.query);

      res.json({
        ok: true,
        provider: "Highlightly",
        result: data,
        count: rows(data).length
      });
    } catch (e) {
      sendError(res, e);
    }
  });
}

app.use((err, req, res, next) => {
  console.error("Unhandled server error:", err);

  if (res.headersSent) return next(err);

  sendError(res, err);
});

app.listen(PORT, () => {
  console.log(`MATCH INTELLIGENCE AI listening on ${PORT}`);
});
