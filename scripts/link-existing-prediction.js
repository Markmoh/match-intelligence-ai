
import { saveFixture, linkPredictionToFixture } from '../src/database/fixtures.js';
import { closePool } from '../src/database/pool.js';

try {
  const fixture = await saveFixture({
    providerId: 'highlightly',
    providerName: 'Highlightly',
    providerFixtureId: '1325432433',
    competitionName: 'Premier League',
    season: '2026',
    homeTeamName: 'Brentford',
    awayTeamName: 'Manchester City',
    kickoffAt: '2026-12-05T20:00:00Z',
    status: 'scheduled'
  });

  const linked = await linkPredictionToFixture('1', fixture.id);

  if (!linked) {
    throw new Error('Prediction ID 1 was not found.');
  }

  console.log('FIXTURE CREATED/VERIFIED AND PREDICTION LINKED:');
  console.log(JSON.stringify({ fixtureId: fixture.id, prediction: linked }, null, 2));
} catch (error) {
  console.error('FIXTURE LINK FAILED:', error.message);
  process.exitCode = 1;
} finally {
  await closePool();
}
