
CREATE TABLE IF NOT EXISTS prediction_market_evaluations (
  id BIGSERIAL PRIMARY KEY,
  prediction_market_id BIGINT NOT NULL UNIQUE
    REFERENCES prediction_markets(id) ON DELETE CASCADE,
  prediction_id BIGINT NOT NULL
    REFERENCES predictions(id) ON DELETE CASCADE,
  fixture_id BIGINT NOT NULL
    REFERENCES fixtures(id) ON DELETE RESTRICT,
  actual_selection_won BOOLEAN NOT NULL,
  selection_correct BOOLEAN NOT NULL,
  brier_score NUMERIC(12,8) NOT NULL,
  log_loss NUMERIC(12,8) NOT NULL,
  evaluated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_market_evaluations_prediction
ON prediction_market_evaluations(prediction_id);

CREATE INDEX IF NOT EXISTS idx_market_evaluations_fixture
ON prediction_market_evaluations(fixture_id);

CREATE INDEX IF NOT EXISTS idx_market_evaluations_time
ON prediction_market_evaluations(evaluated_at DESC);
