/**
 * Append-only prediction storage. A forecast is a historical record: never update
 * its input/output snapshots after insertion. Corrections require a new prediction.
 */
export async function savePrediction(db, record) {
  const required = ['modelVersionId', 'homeTeamName', 'awayTeamName', 'inputSnapshot', 'outputSnapshot'];
  for (const key of required) {
    if (record[key] === undefined || record[key] === null || record[key] === '') {
      throw new TypeError(`Missing required prediction field: ${key}`);
    }
  }

  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const inserted = await client.query(
      `INSERT INTO predictions (
        fixture_id, model_version_id, provider_id, predicted_at, kickoff_at_snapshot,
        home_team_name_snapshot, away_team_name_snapshot, competition_name_snapshot,
        input_snapshot, output_snapshot, evidence_snapshot, is_pregame
      ) VALUES ($1,$2,$3,COALESCE($4::timestamptz,NOW()),$5,$6,$7,$8,$9::jsonb,$10::jsonb,$11::jsonb,$12)
      RETURNING id, predicted_at`,
      [record.fixtureId ?? null, record.modelVersionId, record.providerId ?? null,
       record.predictedAt ?? null, record.kickoffAt ?? null, record.homeTeamName,
       record.awayTeamName, record.competitionName ?? null,
       JSON.stringify(record.inputSnapshot), JSON.stringify(record.outputSnapshot),
       JSON.stringify(record.evidenceSnapshot ?? {}), record.isPregame !== false]
    );

    const prediction = inserted.rows[0];
    for (const market of record.markets ?? []) {
      await client.query(
        `INSERT INTO prediction_markets (prediction_id, market_code, selection, probability, fair_odds)
         VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (prediction_id, market_code, selection) DO NOTHING`,
        [prediction.id, market.marketCode, market.selection, market.probability, market.fairOdds ?? null]
      );
    }

    await client.query('COMMIT');
    return prediction;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export async function getPrediction(db, predictionId) {
  const result = await db.query(
    `SELECT p.*, mv.code AS model_code, mv.version AS model_version
     FROM predictions p
     JOIN model_versions mv ON mv.id = p.model_version_id
     WHERE p.id = $1`,
    [predictionId]
  );
  return result.rows[0] ?? null;
}
