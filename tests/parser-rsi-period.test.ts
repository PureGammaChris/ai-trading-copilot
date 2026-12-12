import { describe, expect, it } from 'vitest';
import { parseStrategy } from '../lib/trading/parser';

describe('parseStrategy RSI period', () => {
  const period = (source: string) => parseStrategy(source).indicators.find((item) => item.name === 'RSI')?.params.period;

  it('does not take the period from another indicator call', () => {
    const freqtrade = `
class Sample(IStrategy):
    stoploss = -0.10
    def populate_indicators(self, dataframe, metadata):
        dataframe['ema200'] = ta.EMA(dataframe, timeperiod=200)
        dataframe['rsi'] = ta.RSI(dataframe, timeperiod=21)
        return dataframe
`;
    expect(period(freqtrade)).toBe(21);
    expect(period(freqtrade.replace('ta.RSI(dataframe, timeperiod=21)', 'ta.RSI(dataframe)'))).toBe(14);
  });

  it('does not read arguments past the end of the RSI call', () => {
    const pine = `//@version=5
strategy("RSI")
r = ta.rsi(close)
plot(ta.sma(close, 50))
if r < 30
    strategy.entry("L", strategy.long)`;
    expect(period(pine)).toBe(14);
  });

  it('reads positional and keyword RSI periods', () => {
    expect(period('r = ta.rsi(close, 9)\nif r < 30: enter_long()')).toBe(9);
    expect(period("df['rsi'] = ta.RSI(df['close'], timeperiod=7)")).toBe(7);
    expect(period("df['rsi'] = pta.rsi(df['close'], length=10)")).toBe(10);
  });

  it.each([
    ['ta.rsi((high + low) / 2, 21)', 21],
    ['ta.rsi(math.max(high, low), 9)', 9],
    ['ta.rsi(\n    close,\n    21\n)', 21],
    ["ta.RSI(df['price), adjusted'], timeperiod=7)", 7],
  ] as const)('reads the literal period in %s', (source, expected) => {
    expect(period(source)).toBe(expected);
  });

  it('does not substitute another numeric argument for a variable or expression', () => {
    expect(period('pta.rsi(close, lookback, 5)')).toBe(14);
    expect(period('ta.rsi(close, 7 + 2)\nplot(ta.sma(close, 50))')).toBe(14);
  });

  it('ignores Pine examples in comments and string literals', () => {
    const examples = `//@version=6
// ta.rsi(close, 9)
note = "rsi_period = 7; // ta.rsi(close, 5)" // rsi_period = 3`;
    expect(period(examples)).toBeUndefined();
    expect(period(examples + '\nr = ta.rsi(close, 21)')).toBe(21);
  });

  it('ignores Python comments and docstrings while preserving floor division', () => {
    const source = `import pandas_ta as pta
"""Example with "quotes":
rsi_period = 5
"""
# pta.rsi(close, 7)
r = pta.rsi(close // 2,  # leave the source rounded
            length=21)`;
    expect(period(source)).toBe(21);
    expect(period("if df['rsi'] < 35:\n    enter_long()")).toBe(14);
  });

  it('accepts a named literal period before the source argument', () => {
    expect(period('ta.rsi(length=21, source=close)')).toBe(21);
    expect(period('ta.RSI(timeperiod=lookback, real=close)')).toBe(14);
  });
});
