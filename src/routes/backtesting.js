
import express from 'express';
import {
  runBacktesting,
  getBacktestingSummary
} from '../database/backtesting.js';

const router = express.Router();

router.post('/run', async (req, res) => {
  try {
    const result = await runBacktesting();
    const summary = await getBacktestingSummary();

    res.json({
      ok: true,
      run: result,
      summary
    });
  } catch (error) {
    console.error('Backtesting run failed:', error);
    res.status(500).json({
      ok: false,
      error: 'Backtesting could not be completed.',
      message: error.message
    });
  }
});

router.get('/summary', async (req, res) => {
  try {
    res.json({
      ok: true,
      summary: await getBacktestingSummary()
    });
  } catch (error) {
    console.error('Backtesting summary failed:', error);
    res.status(500).json({
      ok: false,
      error: 'Backtesting summary could not be retrieved.',
      message: error.message
    });
  }
});

export default router;
