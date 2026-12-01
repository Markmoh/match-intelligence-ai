
CREATE TABLE IF NOT EXISTS prediction_evaluations (
  id BIGSERIAL PRIMARY KEY,
  prediction_id BIGINT NOT NULL UNIQUE
    REFERENCES predictions(id) ON DELETE RESTRICT,
  fixture_id BIGINT NOT NULL
    REFERENCES fixtures(id) ON DELETE RESTRICT,
  evaluated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  actual_home_score INTEGER NOT NULL CHECK (actual_home_score >= 0),
  actual_away_score INTEGER NOT NULL CHECK (actual_away_score >= 0),
  actual_outcome TEXT NOT NULL
    CHECK (actual_outcome IN ('Home', 'Draw', 'Away')),
  predicted_outcome TEXT,
  outcome_correct BOOLEAN NOT NULL,
  brier_score NUMERIC(12,8)
);

CREATE INDEX IF NOT EXISTS idx_evaluations_fixture
ON prediction_evaluations (fixture_id);

CREATE INDEX IF NOT EXISTS idx_evaluations_time
ON prediction_evaluations (evaluated_at DESC);
