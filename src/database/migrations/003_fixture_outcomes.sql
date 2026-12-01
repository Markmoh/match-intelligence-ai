
CREATE TABLE IF NOT EXISTS fixtures (
  id BIGSERIAL PRIMARY KEY,
  provider_id TEXT NOT NULL,
  provider_fixture_id TEXT NOT NULL,
  competition_name TEXT,
  season TEXT,
  home_team_name TEXT NOT NULL,
  away_team_name TEXT NOT NULL,
  kickoff_at TIMESTAMPTZ,
  venue TEXT,
  status TEXT NOT NULL DEFAULT 'scheduled',
  home_score INTEGER,
  away_score INTEGER,
  result_updated_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  UNIQUE (provider_id, provider_fixture_id),

  CHECK (home_score IS NULL OR home_score >= 0),
  CHECK (away_score IS NULL OR away_score >= 0)
);

CREATE INDEX IF NOT EXISTS idx_fixtures_kickoff
ON fixtures (kickoff_at);

CREATE INDEX IF NOT EXISTS idx_fixtures_status
ON fixtures (status);

CREATE TABLE IF NOT EXISTS prediction_evaluations (
  id BIGSERIAL PRIMARY KEY,
  prediction_id BIGINT NOT NULL UNIQUE
    REFERENCES predictions(id),
  fixture_id BIGINT NOT NULL
    REFERENCES fixtures(id),
  evaluated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  actual_home_score INTEGER NOT NULL,
  actual_away_score INTEGER NOT NULL,
  actual_outcome TEXT NOT NULL,
  predicted_outcome TEXT,
  outcome_correct BOOLEAN NOT NULL,
  brier_score NUMERIC(12,8),

  CHECK (actual_home_score >= 0),
  CHECK (actual_away_score >= 0),
  CHECK (actual_outcome IN ('Home', 'Draw', 'Away'))
);

CREATE INDEX IF NOT EXISTS idx_evaluations_fixture
ON prediction_evaluations (fixture_id);
