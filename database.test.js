import test from 'node:test';
import assert from 'node:assert/strict';
import { databaseConfigured } from '../src/database/pool.js';
import { savePrediction } from '../src/database/repositories/predictions.js';

test('databaseConfigured requires a non-empty DATABASE_URL', () => {
  assert.equal(databaseConfigured({}), false);
  assert.equal(databaseConfigured({ DATABASE_URL: '   ' }), false);
  assert.equal(databaseConfigured({ DATABASE_URL: 'postgres://localhost/test' }), true);
});

test('savePrediction rejects missing required fields before opening a connection', async () => {
  let connected = false;
  const db = { connect: async () => { connected = true; throw new Error('should not connect'); } };
  await assert.rejects(() => savePrediction(db, { homeTeamName: 'A' }), /Missing required prediction field/);
  assert.equal(connected, false);
});

test('savePrediction writes a prediction and markets in one transaction', async () => {
  const calls = [];
  const client = {
    async query(sql, params = []) {
      calls.push({ sql: sql.replace(/\s+/g, ' ').trim(), params });
      if (sql.includes('RETURNING id, predicted_at')) return { rows: [{ id: 41, predicted_at: '2026-12-01T10:00:00Z' }] };
      return { rows: [], rowCount: 1 };
    },
    release() { calls.push({ sql: 'RELEASE' }); }
  };
  const db = { connect: async () => client };
  const result = await savePrediction(db, {
    modelVersionId: 1,
    homeTeamName: 'Home FC',
    awayTeamName: 'Away FC',
    inputSnapshot: { sample: 5 },
    outputSnapshot: { home: 0.5 },
    markets: [{ marketCode: '1X2', selection: 'HOME', probability: 0.5 }]
  });
  assert.equal(result.id, 41);
  assert.equal(calls[0].sql, 'BEGIN');
  assert.ok(calls.some(x => x.sql.startsWith('INSERT INTO predictions')));
  assert.ok(calls.some(x => x.sql.startsWith('INSERT INTO prediction_markets')));
  assert.equal(calls.at(-2).sql, 'COMMIT');
  assert.equal(calls.at(-1).sql, 'RELEASE');
});
