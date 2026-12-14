import { describe, expect, it } from 'vitest';
import { runBacktest } from '../lib/trading/backtest';
import { parseStrategy } from '../lib/trading/parser';
import type { MarketCandle } from '../lib/trading/types';

function candlesFrom(closes: number[]): MarketCandle[] {
  return closes.map((close, index) => ({
    openTime: index * 3_600_000,
    closeTime: (index + 1) * 3_600_000 - 1,
    open: close,
    high: close * 1.01,
    low: close * 0.99,
    close,
    volume: 100,
  }));
}

describe('runBacktest', () => {
  it('runs a reproducible long-only RSI simulation', () => {
    const source = `
      rsi_period = 3
      stop_loss = -0.05
      max_position_size = 0.5
      fee_bps = 4
      slippage_bps = 2
      if rsi < 35:
          enter_long()
      elif rsi > 65:
          exit_long()
    `;
    const closes = [
      100, 99, 98, 97, 96, 95, 94, 96, 98, 100,
      102, 104, 103, 101, 99, 97, 95, 93, 95, 97,
      99, 101, 103, 105, 104, 102, 100, 98, 96, 94,
      96, 98, 100, 102, 104, 106, 105, 103, 101, 99,
    ];
    const result = runBacktest(parseStrategy(source), candlesFrom(closes), { initialCapital: 10_000 });

    expect(result.engineVersion).toBe('0.5.0');
    expect(result.mode).toBe('historical-simulation');
    expect(result.metrics.tradeCount).toBeGreaterThan(0);
    expect(result.equityCurve).toHaveLength(closes.length);
    expect(result.metrics.totalFees).toBeGreaterThan(0);
    expect(Number.isFinite(result.metrics.maxDrawdownPct)).toBe(true);
  });

  it('uses executable RSI thresholds when earlier examples disagree', () => {
    const source = `
      # Example: if rsi < 15
      note = "exit when rsi > 95"
      df['rsi'] = ta.RSI(df['close'].shift(1), timeperiod=7)
      if df['rsi'] < 35:
          enter_long()
      elif df['rsi'] > 65:
          exit_long()
    `;

    const result = runBacktest(parseStrategy(source), candlesFrom(Array(32).fill(100)));
    expect(result.assumptions).toMatchObject({ rsiPeriod: 7, longEntryRsi: 35, longExitRsi: 65 });
  });

  it('evaluates a close signal and fills at the next candle open', () => {
    const source = `
      rsi_period = 3
      max_position_size = 0.5
      if rsi < 60:
          enter_long()
      elif rsi > 90:
          exit_long()
    `;
    const candles = candlesFrom(Array(32).fill(100));
    candles[4].open = 110;
    candles[4].high = 112;
    candles[4].low = 99;
    candles[4].close = 100;

    const result = runBacktest(parseStrategy(source), candles, {
      initialCapital: 10_000,
      feeBps: 0,
      slippageBps: 0,
    });

    expect(result.trades[0]?.entryTime).toBe(candles[4].openTime);
    expect(result.trades[0]?.entryPrice).toBe(110);
  });

  it('treats a flat RSI series as neutral instead of overbought', () => {
    const source = `
      rsi_period = 3
      max_position_size = 0.5
      if rsi < 60:
          enter_long()
      elif rsi > 90:
          exit_long()
    `;

    const result = runBacktest(parseStrategy(source), candlesFrom(Array(32).fill(100)), {
      initialCapital: 10_000,
      feeBps: 0,
      slippageBps: 0,
    });

    expect(result.metrics.tradeCount).toBe(1);
    expect(result.trades[0]?.exitReason).toBe('end-of-data');
  });

  it('enforces an extracted stop-loss using candle OHLC', () => {
    const source = `
      rsi_period = 3
      stop_loss = -0.05
      max_position_size = 0.5
      if rsi < 60:
          enter_long()
      elif rsi > 90:
          exit_long()
    `;
    const candles = candlesFrom(Array(32).fill(100));
    candles[6].low = 90;

    const result = runBacktest(parseStrategy(source), candles, {
      initialCapital: 10_000,
      feeBps: 0,
      slippageBps: 0,
    });

    expect(result.trades[0]?.exitReason).toBe('stop-loss');
    expect(result.trades[0]?.exitPrice).toBe(95);
  });

  it('fails closed on malformed candle ranges', () => {
    const source = `
      rsi_period = 3
      if rsi < 30:
          enter_long()
      elif rsi > 70:
          exit_long()
    `;
    const candles = candlesFrom(Array(32).fill(100));
    candles[10].high = 90;

    expect(() => runBacktest(parseStrategy(source), candles)).toThrow(/OHLC range is inconsistent/);
  });

  it('runs a strategy whose stop is disabled with stoploss = -1 instead of rejecting it', () => {
    const source = `
      rsi_period = 3
      stoploss = -1
      if rsi < 60:
          enter_long()
      elif rsi > 90:
          exit_long()
    `;
    const candles = candlesFrom(Array(32).fill(100));
    candles[6].low = 1;

    const result = runBacktest(parseStrategy(source), candles, { feeBps: 0, slippageBps: 0 });

    expect(result.assumptions.stopLossPct).toBeUndefined();
    expect(result.trades[0]?.exitReason).toBe('end-of-data');
  });
});
