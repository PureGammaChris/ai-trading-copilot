# AI Trading Copilot

AI-native quantitative research workspace built with Next.js, TypeScript, Vercel AI SDK, PostgreSQL/Drizzle, TradingView, deterministic strategy parsing, risk analysis, and reproducible historical simulation.

The project has been upgraded from a prompt-only strategy reviewer into a research runtime with a clear boundary between **deterministic trading logic** and **AI explanation/orchestration**.

## What it does

- Parses Python, Freqtrade, Hummingbot, and Pine-like strategy source into a stable `StrategyIR`
- Extracts symbols, timeframe, indicators, RSI thresholds, sizing, leverage, stop-loss, DCA, fees, and slippage when explicitly present
- Runs deterministic risk checks for missing stops/exits, leverage, DCA exposure, look-ahead bias, martingale patterns, execution assumptions, and parser uncertainty
- Runs a deterministic historical simulation for supported long-only RSI threshold strategies using closed Binance public OHLCV
- Uses signal-at-close / next-open execution, applies extracted stop-loss/take-profit rules, models fixed fees/slippage, and reports return, max drawdown, Sharpe, win rate, profit factor, trade count, and total fees
- Fetches read-only Binance public market snapshots with source and freshness metadata
- Uses AI SDK structured output to explain deterministic evidence when `OPENAI_API_KEY` is configured
- Exposes read-only agent tools for parsing, risk analysis, market context, and backtesting
- Provides a TradingView-centered research workspace
- Includes a versioned PostgreSQL/Drizzle persistence model for strategies, analysis runs, backtests, and audit events
- Includes tests and GitHub Actions CI

## Safety boundary

This repository **does not expose live order placement**. The AI tool layer is read-only/research-only: it can parse strategies, inspect public market data, run risk checks, and run historical simulations.

If execution is added later, keep the architecture:

```text
LLM -> TradingIntent proposal -> deterministic policy/risk -> OMS -> ExecutionAdapter -> venue
```

Do not connect model output directly to an exchange order endpoint.

## Architecture

```mermaid
flowchart TD
  U[User] --> UI[Next.js Research Workspace]
  UI --> ANALYZE[/api/analyze-strategy]
  UI --> BT[/api/backtest]
  UI --> MARKET[/api/market-snapshot]
  UI --> CHAT[/api/chat]

  ANALYZE --> PARSER[Strategy Parser]
  PARSER --> IR[Strategy IR v1]
  IR --> RISK[Deterministic Risk Engine]
  ANALYZE --> AI[AI Structured Review]
  RISK --> AI

  BT --> DATA[Binance Public OHLCV]
  BT --> ENGINE[Backtest Engine v0.5]
  MARKET --> DATA

  CHAT --> TOOLS[Read-only Copilot Tools]
  TOOLS --> PARSER
  TOOLS --> RISK
  TOOLS --> DATA
  TOOLS --> ENGINE

  SCHEMA[(PostgreSQL / Drizzle schema
  prepared for future persistence)]
```

See [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) for design boundaries and extension points.

## Strategy IR

`lib/trading/types.ts` defines the contract between language parsing and downstream systems. This lets future AST-specific adapters replace heuristic extraction without changing the risk engine, backtest API, database contracts, or UI.

Example extracted fields:

```text
language
universe.symbols
universe.timeframe
indicators[]
entries[]
exits[]
risk.stopLossPct
risk.maxLeverage
risk.maxPositionPct
risk.dcaSteps
execution.orderType
execution.feeBps
execution.slippageBps
sourceHash
```

### Interpreting RSI parameters

Check `indicators`, `entries`, and `exits` before running a simulation. The parser reads a literal `rsi_period` assignment first, then looks for a numeric period in an RSI call. For example, `ta.rsi(math.max(high, low), 9)` yields 9. Named arguments such as `timeperiod=7` also work across line breaks. A variable or expression such as `length=lookback` cannot be evaluated and the period defaults to 14 when no literal period is found.

The parser ignores example comparisons in Python and Pine comments and string literals. It preserves RSI column references such as `df['rsi'] < 35`. When it cannot extract a threshold, the simulator defaults to 30 for entry and 70 for exit. Review the returned `assumptions` for the values used.

## Backtest scope

The built-in `v0.5.0` simulator intentionally supports a narrow, explicit contract:

- long-only RSI threshold strategies
- closed Binance public candles only
- signals evaluated at candle close with signal-driven fills at the next candle open
- extracted stop-loss/take-profit handling plus configurable fixed fee/slippage
- deterministic position allocation

An extracted long stop of 100% or more disables the simulated stop. For example, Freqtrade's `stoploss = -1` appears as `risk.stopLossPct = 100` in the parsed strategy. The risk report flags missing stop coverage and the simulation runs without a stop.

It does **not** silently claim support for unsupported strategy semantics. Queue position, order-book depth, partial fills, funding, borrow costs, liquidation, and venue-specific order behavior are future adapter responsibilities.

## API

### `POST /api/analyze-strategy`

Input:

```json
{
  "name": "RSI Research",
  "strategy": "if rsi < 30: enter_long()"
}
```

Returns Strategy IR, deterministic risk report, AI/fallback review, and reproducibility metadata.

### `POST /api/backtest`

Input:

```json
{
  "strategy": "...",
  "symbol": "BTCUSDT",
  "interval": "1h",
  "limit": 500,
  "initialCapital": 10000
}
```

Returns data-source metadata, dataset hash, assumptions, metrics, trades, equity curve, and limitations.

### `GET /api/market-snapshot?symbol=BTCUSDT&interval=1h`

Returns a read-only Binance public snapshot with freshness metadata.

### `POST /api/chat`

AI SDK UI-message endpoint with multi-step read-only tools:

- `parse_strategy`
- `analyze_risk`
- `market_snapshot`
- `run_backtest`

## Database model

The Drizzle schema includes:

- `workspaces`
- `strategies`
- `strategy_versions`
- `analysis_runs`
- `backtest_runs`
- `audit_events`

The schema is designed to retain source hashes, prompt/model versions, deterministic outputs, dataset hashes, assumptions, metrics, trades, and tool traces. **The current API routes do not yet write analysis/backtest runs to PostgreSQL**; the schema is a prepared persistence contract, not an active runtime guarantee.

## Tech stack

- Next.js 16
- React 19
- TypeScript
- Vercel AI SDK 7
- OpenAI provider
- PostgreSQL + Drizzle ORM
- Tailwind CSS 4
- TradingView advanced chart embed
- Vitest
- GitHub Actions

Dependencies are pinned to exact versions in `package.json` instead of `latest` tags.

## Local setup

Node.js 22.13.0+ and npm 11.6.0+ are required. CI pins npm 11.14.0 to avoid the npm 10.9.x Arborist peer-resolution crash seen on current Node 22 GitHub runners.

```bash
npm --version
npm install
cp .env.example .env.local
npm run dev
```

Environment variables:

```bash
OPENAI_API_KEY=
AI_MODEL=gpt-5.4
DATABASE_URL=postgres://postgres:postgres@localhost:5432/ai_trading_copilot
BINANCE_REST_URL=https://api.binance.com
```

`OPENAI_API_KEY` is optional for deterministic analysis/backtesting. It is required only for AI-generated reviews and `/api/chat`.

## Quality checks

```bash
npm run lint
npm run typecheck
npm test
npm run build
```

CI runs the same quality gates on pushes to `main` and pull requests.

A lightweight `GET /api/health` endpoint reports process liveness and configured capabilities without probing or mutating external systems. See [`docs/OPERATIONS.md`](docs/OPERATIONS.md) for deployment boundaries and failure semantics.

## Database

```bash
npm run db:generate
npm run db:migrate
```

Review generated migrations before applying them to an existing database.

## Next engineering milestones

1. Language-specific AST adapters for Python/Freqtrade and Pine
2. Event-driven simulator with limit orders, partial fills, funding, borrow, and liquidation
3. Walk-forward, Monte Carlo, parameter-sensitivity, and regime segmentation tools
4. Workspace authentication/RBAC, rate limiting, and persistent run history before public multi-user deployment
5. Provider interface for Hyperliquid/IBKR/internal market data
6. Read-only portfolio/runtime adapters before any proposal-to-execution workflow
7. Agent eval suite covering look-ahead bias, overfitting, sizing, leverage, and execution-risk detection

## Disclaimer

This repository is for engineering and quantitative research. Historical simulations are not guarantees of future results and the application does not provide financial advice or live execution.
