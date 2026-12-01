CREATE TABLE IF NOT EXISTS providers (
  id BIGSERIAL PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS competitions (
  id BIGSERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  country_code CHAR(2),
  competition_type TEXT,
  gender TEXT NOT NULL DEFAULT 'men',
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (name, country_code, gender)
);

CREATE TABLE IF NOT EXISTS seasons (
  id BIGSERIAL PRIMARY KEY,
  competition_id BIGINT NOT NULL REFERENCES competitions(id) ON DELETE RESTRICT,
  name TEXT NOT NULL,
  start_date DATE,
  end_date DATE,
  is_current BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (start_date IS NULL OR end_date IS NULL OR end_date >= start_date),
  UNIQUE (competition_id, name)
);
CREATE INDEX IF NOT EXISTS idx_seasons_competition_current ON seasons(competition_id, is_current);

CREATE TABLE IF NOT EXISTS teams (
  id BIGSERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  short_name TEXT,
  country_code CHAR(2),
  team_type TEXT NOT NULL DEFAULT 'club',
  logo_url TEXT,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_teams_name_lower ON teams(LOWER(name));

CREATE TABLE IF NOT EXISTS provider_entities (
  id BIGSERIAL PRIMARY KEY,
  provider_id BIGINT NOT NULL REFERENCES providers(id) ON DELETE RESTRICT,
  entity_type TEXT NOT NULL CHECK (entity_type IN ('competition', 'team', 'season', 'fixture')),
  canonical_id BIGINT NOT NULL,
  external_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (provider_id, entity_type, external_id),
  UNIQUE (provider_id, entity_type, canonical_id)
);
CREATE INDEX IF NOT EXISTS idx_provider_entities_canonical ON provider_entities(entity_type, canonical_id);

CREATE TABLE IF NOT EXISTS fixtures (
  id BIGSERIAL PRIMARY KEY,
  competition_id BIGINT REFERENCES competitions(id) ON DELETE RESTRICT,
  season_id BIGINT REFERENCES seasons(id) ON DELETE RESTRICT,
  home_team_id BIGINT NOT NULL REFERENCES teams(id) ON DELETE RESTRICT,
  away_team_id BIGINT NOT NULL REFERENCES teams(id) ON DELETE RESTRICT,
  kickoff_at TIMESTAMPTZ,
  status TEXT NOT NULL DEFAULT 'scheduled',
  venue_name TEXT,
  venue_city TEXT,
  home_score SMALLINT,
  away_score SMALLINT,
  provider_id BIGINT REFERENCES providers(id) ON DELETE RESTRICT,
  provider_fixture_id TEXT,
  source_updated_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (home_team_id <> away_team_id),
  CHECK (home_score IS NULL OR home_score >= 0),
  CHECK (away_score IS NULL OR away_score >= 0),
  UNIQUE (provider_id, provider_fixture_id)
);
CREATE INDEX IF NOT EXISTS idx_fixtures_kickoff ON fixtures(kickoff_at);
CREATE INDEX IF NOT EXISTS idx_fixtures_competition_season ON fixtures(competition_id, season_id);
CREATE INDEX IF NOT EXISTS idx_fixtures_teams ON fixtures(home_team_id, away_team_id);
CREATE INDEX IF NOT EXISTS idx_fixtures_status ON fixtures(status);

CREATE TABLE IF NOT EXISTS provider_payloads (
  id BIGSERIAL PRIMARY KEY,
  provider_id BIGINT NOT NULL REFERENCES providers(id) ON DELETE RESTRICT,
  entity_type TEXT NOT NULL,
  external_id TEXT,
  fixture_id BIGINT REFERENCES fixtures(id) ON DELETE SET NULL,
  request_path TEXT,
  payload JSONB NOT NULL,
  retrieved_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  payload_hash TEXT
);
CREATE INDEX IF NOT EXISTS idx_provider_payloads_entity ON provider_payloads(provider_id, entity_type, external_id);
CREATE INDEX IF NOT EXISTS idx_provider_payloads_fixture ON provider_payloads(fixture_id, retrieved_at DESC);
CREATE INDEX IF NOT EXISTS idx_provider_payloads_retrieved ON provider_payloads(retrieved_at DESC);

CREATE TABLE IF NOT EXISTS model_versions (
  id BIGSERIAL PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  version TEXT NOT NULL,
  description TEXT,
  configuration JSONB NOT NULL DEFAULT '{}'::jsonb,
  active BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (name, version)
);

CREATE TABLE IF NOT EXISTS predictions (
  id BIGSERIAL PRIMARY KEY,
  fixture_id BIGINT REFERENCES fixtures(id) ON DELETE RESTRICT,
  model_version_id BIGINT NOT NULL REFERENCES model_versions(id) ON DELETE RESTRICT,
  provider_id BIGINT REFERENCES providers(id) ON DELETE SET NULL,
  predicted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  kickoff_at_snapshot TIMESTAMPTZ,
  home_team_name_snapshot TEXT NOT NULL,
  away_team_name_snapshot TEXT NOT NULL,
  competition_name_snapshot TEXT,
  input_snapshot JSONB NOT NULL,
  output_snapshot JSONB NOT NULL,
  evidence_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
  is_pregame BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_predictions_fixture_time ON predictions(fixture_id, predicted_at DESC);
CREATE INDEX IF NOT EXISTS idx_predictions_model_time ON predictions(model_version_id, predicted_at DESC);

CREATE TABLE IF NOT EXISTS prediction_markets (
  id BIGSERIAL PRIMARY KEY,
  prediction_id BIGINT NOT NULL REFERENCES predictions(id) ON DELETE CASCADE,
  market_code TEXT NOT NULL,
  selection TEXT NOT NULL,
  probability NUMERIC(8,6) NOT NULL CHECK (probability >= 0 AND probability <= 1),
  fair_odds NUMERIC(12,6),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (prediction_id, market_code, selection)
);
CREATE INDEX IF NOT EXISTS idx_prediction_markets_code ON prediction_markets(market_code, selection);

CREATE TABLE IF NOT EXISTS match_outcomes (
  id BIGSERIAL PRIMARY KEY,
  fixture_id BIGINT NOT NULL UNIQUE REFERENCES fixtures(id) ON DELETE RESTRICT,
  home_score SMALLINT NOT NULL CHECK (home_score >= 0),
  away_score SMALLINT NOT NULL CHECK (away_score >= 0),
  status TEXT NOT NULL DEFAULT 'final',
  confirmed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  source_payload_id BIGINT REFERENCES provider_payloads(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS data_quality_logs (
  id BIGSERIAL PRIMARY KEY,
  provider_id BIGINT REFERENCES providers(id) ON DELETE SET NULL,
  entity_type TEXT NOT NULL,
  entity_id BIGINT,
  severity TEXT NOT NULL CHECK (severity IN ('info', 'warning', 'error')),
  check_code TEXT NOT NULL,
  message TEXT NOT NULL,
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_data_quality_created ON data_quality_logs(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_data_quality_severity ON data_quality_logs(severity, created_at DESC);

CREATE TABLE IF NOT EXISTS provider_request_logs (
  id BIGSERIAL PRIMARY KEY,
  provider_id BIGINT REFERENCES providers(id) ON DELETE SET NULL,
  request_path TEXT NOT NULL,
  http_status INTEGER,
  duration_ms INTEGER,
  cache_hit BOOLEAN NOT NULL DEFAULT FALSE,
  error_code TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_provider_request_logs_created ON provider_request_logs(created_at DESC);
