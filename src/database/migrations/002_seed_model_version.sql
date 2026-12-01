
INSERT INTO model_versions (
  code,
  name,
  version,
  description,
  configuration,
  active
)
VALUES (
  'evidence-first-poisson-v3',
  'Match Intelligence AI Evidence-First Poisson',
  '3.0',
  'Baseline registration for the existing V3.0 prediction engine.',
  '{"homeGoals":1.45,"awayGoals":1.15,"priorMatches":2.5,"recencyWeight":0.82}'::jsonb,
  TRUE
)
ON CONFLICT (code) DO NOTHING;
