
import { getPool, closePool } from '../src/database/pool.js';
import { collectFinishedResults } from '../src/database/result-collector.js';
import { runBacktesting } from '../src/database/backtesting.js';
import { getBacktestingSummary } from '../src/database/backtesting.js';

try {
  const db = await getPool();

  const collection = await collectFinishedResults({
    db,
    daysBack: 7,
    maxDates: 8
  });

  // Evaluate all eligible predictions, including results
  // collected during this run.
  const backtesting = await runBacktesting();

  const summary = await getBacktestingSummary();

  console.log('PHASE 5 RESULT COLLECTION COMPLETED');

  console.log(JSON.stringify({
    collection,
    backtesting,
    performance: summary.overall,
    models: summary.models,
    markets: summary.markets
  }, null, 2));

} catch (error) {
  console.error('PHASE 5 COLLECTION FAILED:', error);
  process.exitCode = 1;
} finally {
  await closePool();
}
