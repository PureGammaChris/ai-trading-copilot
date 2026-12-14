import { createHash } from 'node:crypto';
import type { IndicatorSpec, StrategyIR, StrategyLanguage, StrategyRule } from './types';

function detectLanguage(source: string): StrategyLanguage {
  const lower = source.toLowerCase();
  if (lower.includes('istrategy') || lower.includes('populate_entry_trend') || lower.includes('freqtrade')) return 'freqtrade';
  if (lower.includes('script_strategy_base') || lower.includes('hummingbot')) return 'hummingbot';
  if (lower.includes('//@version=') || lower.includes('strategy.entry(')) return 'pine';
  if (/^\s*#/m.test(source) || /\bdef\s+\w+\s*\(/.test(source) || /\bimport\s+/.test(source) || /\bif\s+.+:/.test(source)) return 'python';
  if (lower.includes('ta.rsi(')) return 'pine';
  return 'unknown';
}

function unique<T>(values: T[]): T[] {
  return [...new Set(values)];
}

function extractSymbols(source: string): string[] {
  const matches = source.toUpperCase().match(/\b[A-Z0-9]{2,12}[\/_-]?(?:USDT|USDC|USD|BTC|ETH)\b/g) ?? [];
  return unique(matches.map((value) => value.replace(/[\/_-]/g, ''))).slice(0, 20);
}

function extractTimeframe(source: string): string | undefined {
  const patterns = [
    /timeframe\s*[:=]\s*["']([^"']+)["']/i,
    /interval\s*[:=]\s*["']([^"']+)["']/i,
    /resolution\s*[:=]\s*["']([^"']+)["']/i,
  ];
  for (const pattern of patterns) {
    const match = source.match(pattern);
    if (match?.[1]) return match[1];
  }
  return undefined;
}

function extractNumeric(source: string, patterns: RegExp[]): number | undefined {
  for (const pattern of patterns) {
    const match = source.match(pattern);
    if (match?.[1] !== undefined) {
      const value = Number(match[1]);
      if (Number.isFinite(value)) return value;
    }
  }
  return undefined;
}

function normalizePercent(value: number | undefined): number | undefined {
  if (value === undefined) return undefined;
  const absolute = Math.abs(value);
  return absolute <= 1 ? absolute * 100 : absolute;
}

// Indicator names must stand alone as identifiers or identifier parts
// (`rsi`, `rsi_period`, `ta.EMA(`, `sma200`), not appear inside unrelated
// words such as `version`/`INTERFACE_VERSION` (rsi), `schema` (ema) or
// `matrix` (atr). Letters are the boundary; digits and `_` are allowed.
function mentionsToken(source: string, token: string): boolean {
  return new RegExp(`(?<![a-z])${token}(?![a-z])`, 'i').test(source);
}

function rsiCode(source: string, language: StrategyLanguage): string {
  // The capture matches either a single or a triple quote. Its backreference
  // keeps comment markers and escaped quotes inside a string out of the code.
  const quoted = /("""|'''|"|')(?:\\[\s\S]|(?!\1)[^\\])*\1/;
  const comment = language === 'pine' ? /\/\/[^\r\n]*/ : /#[^\r\n]*/;
  return source.replace(new RegExp(quoted.source + '|' + comment.source, 'g'), (token) => {
    // Preserve indicator column names such as df['rsi'] and df['rsi_14'].
    if (/^["']rsi[\w-]*["']$/i.test(token)) return token;
    // Keep offsets and line breaks so rule evidence can quote the original source.
    const mask = token.startsWith('"') || token.startsWith("'") ? '_' : ' ';
    return token.replace(/[^\r\n]/g, mask);
  });
}

function extractRsiCallPeriod(source: string): number | undefined {
  const groups: ({ argumentStart: number; index: number } | null)[] = [];
  for (const token of source.matchAll(/\brsi\s*\(|[()[\]{},]/gi)) {
    const text = token[0];
    if (text.endsWith('(') || text === '[' || text === '{') {
      groups.push(/^rsi/i.test(text) ? { argumentStart: token.index + text.length, index: 0 } : null);
      continue;
    }

    // Only a separator at this call's depth ends an RSI argument. A named
    // period can appear anywhere, a positional period is the second argument.
    const call = groups.at(-1);
    if (call) {
      const argument = source.slice(call.argumentStart, token.index).trim();
      const literal = /^(?:(timeperiod|length|period|window)\s*=\s*)?(\d+(?:\.\d+)?)$/i.exec(argument);
      if (literal && (literal[1] || call.index === 1)) {
        const period = Number(literal[2]);
        if (Number.isFinite(period)) return period;
      }
      call.argumentStart = token.index + 1;
      call.index++;
    }
    if (text !== ',') groups.pop();
  }
  return undefined;
}

function collectIndicators(source: string, code: string): IndicatorSpec[] {
  const indicators: IndicatorSpec[] = [];

  if (mentionsToken(code, 'rsi')) {
    const period = extractNumeric(code, [
      /rsi[_\s-]?period\s*[:=]\s*(\d+(?:\.\d+)?)/i,
    ]) ?? extractRsiCallPeriod(code) ?? 14;
    indicators.push({ name: 'RSI', params: { period }, evidence: `Detected RSI usage (period ${period}).` });
  }

  for (const name of ['EMA', 'SMA', 'MACD', 'ATR', 'VWAP', 'BOLLINGER']) {
    if (mentionsToken(source, name) || (name === 'BOLLINGER' && mentionsToken(source, 'bbands'))) {
      indicators.push({ name, params: {}, evidence: `Detected ${name} usage in strategy source.` });
    }
  }

  return indicators;
}

function collectRules(source: string, code: string): { entries: StrategyRule[]; exits: StrategyRule[] } {
  const entries: StrategyRule[] = [];
  const exits: StrategyRule[] = [];

  // The comparison must directly follow the RSI operand: no other `<`/`>` in
  // between, so `rsi < 30 and volume > 0` does not yield an `RSI > 0` exit.
  const rsiLongEntry = /(?<![a-z])rsi(?![a-z])[^\n<>]{0,80}?<\s*(\d+(?:\.\d+)?)/i.exec(code);
  if (rsiLongEntry) {
    entries.push({
      side: 'entry',
      direction: 'long',
      expression: `RSI < ${rsiLongEntry[1]}`,
      evidence: source.slice(rsiLongEntry.index, rsiLongEntry.index + rsiLongEntry[0].length),
    });
  }

  const rsiLongExit = /(?<![a-z])rsi(?![a-z])[^\n<>]{0,80}?>\s*(\d+(?:\.\d+)?)/i.exec(code);
  if (rsiLongExit) {
    exits.push({
      side: 'exit',
      direction: 'flat',
      expression: `RSI > ${rsiLongExit[1]}`,
      evidence: source.slice(rsiLongExit.index, rsiLongExit.index + rsiLongExit[0].length),
    });
  }

  const lower = source.toLowerCase();
  if (entries.length === 0 && /(enter_long|strategy\.entry|buy\s*=\s*true|open_long)/i.test(source)) {
    entries.push({ side: 'entry', direction: 'long', expression: 'Custom long-entry condition', evidence: 'Detected long-entry action.' });
  }
  if (exits.length === 0 && /(exit_long|strategy\.close|sell\s*=\s*true|close_long)/i.test(source)) {
    exits.push({ side: 'exit', direction: 'flat', expression: 'Custom exit condition', evidence: 'Detected exit action.' });
  }
  if (lower.includes('short') && entries.every((rule) => rule.direction !== 'short')) {
    entries.push({ side: 'entry', direction: 'short', expression: 'Custom short-entry condition', evidence: 'Detected short-side strategy logic.' });
  }

  return { entries, exits };
}

function detectOrderType(source: string): 'market' | 'limit' | 'unknown' {
  const lower = source.toLowerCase();
  if (lower.includes('limit')) return 'limit';
  if (lower.includes('market')) return 'market';
  return 'unknown';
}

export function parseStrategy(source: string, name = 'Untitled Strategy'): StrategyIR {
  const trimmed = source.trim();
  if (!trimmed) throw new Error('Strategy source is empty.');

  const language = detectLanguage(trimmed);
  const code = rsiCode(trimmed, language);
  const { entries, exits } = collectRules(trimmed, code);
  const warnings: string[] = [];
  if (entries.length === 0) warnings.push('No deterministic entry rule could be extracted.');
  if (exits.length === 0) warnings.push('No deterministic exit rule could be extracted.');
  if (language === 'unknown') warnings.push('Strategy language could not be identified reliably.');

  const stopLossPct = normalizePercent(extractNumeric(trimmed, [
    /stop[_\s-]?loss\s*[:=]\s*(-?\d+(?:\.\d+)?)/i,
    /stoploss\s*[:=]\s*(-?\d+(?:\.\d+)?)/i,
  ]));
  const takeProfitPct = normalizePercent(extractNumeric(trimmed, [
    /take[_\s-]?profit\s*[:=]\s*(-?\d+(?:\.\d+)?)/i,
    /takeprofit\s*[:=]\s*(-?\d+(?:\.\d+)?)/i,
  ]));
  const maxLeverage = extractNumeric(trimmed, [
    /max[_\s-]?leverage\s*[:=]\s*(\d+(?:\.\d+)?)/i,
    /leverage\s*[:=]\s*(\d+(?:\.\d+)?)/i,
  ]);
  const maxPositionPct = normalizePercent(extractNumeric(trimmed, [
    /max[_\s-]?position(?:_size)?\s*[:=]\s*(\d+(?:\.\d+)?)/i,
    /position[_\s-]?size\s*[:=]\s*(0?\.\d+|\d+(?:\.\d+)?)/i,
  ]));
  const maxDrawdownPct = normalizePercent(extractNumeric(trimmed, [
    /max[_\s-]?drawdown\s*[:=]\s*(\d+(?:\.\d+)?)/i,
  ]));
  const dcaSteps = extractNumeric(trimmed, [
    /max[_\s-]?(?:entry_)?adjustments\s*[:=]\s*(\d+)/i,
    /dca[_\s-]?(?:steps|orders)\s*[:=]\s*(\d+)/i,
  ]);
  const feeBps = extractNumeric(trimmed, [/fee[_\s-]?bps\s*[:=]\s*(\d+(?:\.\d+)?)/i]) ?? 4;
  const slippageBps = extractNumeric(trimmed, [/slippage[_\s-]?bps\s*[:=]\s*(\d+(?:\.\d+)?)/i]) ?? 2;

  return {
    version: '1.0',
    name,
    sourceHash: createHash('sha256').update(trimmed).digest('hex'),
    language,
    universe: {
      symbols: extractSymbols(trimmed),
      timeframe: extractTimeframe(trimmed),
    },
    indicators: collectIndicators(trimmed, code),
    entries,
    exits,
    risk: {
      stopLossPct,
      takeProfitPct,
      maxLeverage,
      maxPositionPct,
      maxDrawdownPct,
      dcaSteps: dcaSteps === undefined ? undefined : Math.round(dcaSteps),
    },
    execution: {
      orderType: detectOrderType(trimmed),
      feeBps,
      slippageBps,
    },
    warnings,
  };
}
