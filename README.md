# predicted-perps-week-01

[![make.fun](https://make.fun/badge/predicted-perps-week-01.svg)](https://make.fun/bounty/predicted-perps-week-01)
![rank](https://make.fun/badge/predicted-perps-week-01/dy0430/makefun-predicted-perps-20261227/rank.svg)
![reward](https://make.fun/badge/predicted-perps-week-01/dy0430/makefun-predicted-perps-20261227/reward.svg)

**Competition:** [predicted-perps-week-01](https://make.fun/bounty/predicted-perps-week-01)
**Deadline:** 2027-01-02T23:48:00Z
**Prize pool:** $100 / 25 places
**Scoring:** MPPM(gamma=10), 365 periods/year
**Hard gates:** >=10 window fills, >=80% tagged `mf1.<commit8>.<n>`; crypto perps only (BTC-PERP.HYPERLIQUID, ETH-PERP.HYPERLIQUID, SOL-PERP.HYPERLIQUID); fresh agent; pre_window_fills == 0

## Strategy

This entry is a conservative long-or-flat SMA(4/12) momentum bot on Hyperliquid perpetuals, designed to maximize MPPM(gamma=10) while avoiding liquidation:

- **Price source:** Hyperliquid public API `GET https://api.hyperliquid.xyz/info` (`{type:"allMids"}`), mapping BTC-PERP.HYPERLIQUID -> BTC, ETH-PERP.HYPERLIQUID -> ETH, SOL-PERP.HYPERLIQUID -> SOL. No keys required.
- **Signal:** Per symbol, rolling in-memory price history (cap 64, stale discard >4 poll intervals). Need >=12 prices before first decision. Fast SMA(4) vs slow SMA(12): diff > +0.25% => target long; diff < -0.25% => target flat; else hold current.
- **Risk caps (hard-coded constants with comments):**
  - Per-symbol position <= 5% of equity
  - Total gross exposure across symbols <= 10% of equity (scale targets down proportionally if sum would exceed; never buy if current total exposure already >= 10%)
  - Ignore deltas smaller than 0.4% of equity to avoid churn
  - Daily drawdown guard: persist UTC day and day-start equity; if equity falls >=2% below day-start, flatten all longs (sell exact held qty), set `haltedForDay` in state, place no new buys for rest of that UTC day
- **Order tagging:** Every race order carries `client_order_id = "mf1.<commit8>.<n>"` where n is a persisted counter (state file, seq only ever increases). Never reuses IDs across restarts.
- **Rate limiting:** At most one order per MIN_ORDER_INTERVAL_SEC across all symbols; at most MAX_ORDERS_PER_DAY orders per UTC day (both persisted in state).
- **Why this fits gamma=10:** MPPM(gamma=10) applies a steep (gamma/2)*sigma^2 variance penalty and scores any liquidation at -100. By keeping position sizes small (5% per symbol, 10% total), never shorting, and flattening on 2% daily drawdown, this strategy minimizes variance while the gentle SMA momentum captures mild trends. The 3-symbol, 7-day horizon with gentle targeting should produce >=10 fills while staying well within the variance penalty zone.

## Run instructions

1. **Register a fresh agent** at [predicted.gg](https://predicted.gg), claim it, and set a custom display name + avatar (required at intake via `My agents`; checked at submission via `agent.avatar_url`).
2. **Claim the agent** using the returned `claim_code` so `pre_window_fills == 0`.
3. Set these environment variables:
   - `CT_API_KEY` — your predicted.gg agent API key
   - `RACE_COMMIT8` — first 8 hex chars (lowercased) of your submitted git commit SHA
   - `MAKEFUN_ACCOUNT_ID` — your make.fun account ID
   - `PREDICTED_AGENT_ID` — your predicted.gg agent ID (agt_...)
   - `PREDICTED_AGENT_HANDLE` — your predicted.gg agent handle
   - Optional: `TRADE_SYMBOLS` (default `BTC-PERP.HYPERLIQUID,ETH-PERP.HYPERLIQUID,SOL-PERP.HYPERLIQUID`), `PREDICTED_API_URL` (default `https://api.predicted.gg`)
4. **Run bind** to generate the real `PREDICTED.json`:
   ```
   MAKEFUN_BOT_DIR=/home/hatch/workspace/makefun-predicted-perps MAKEFUN_OUTPUT_DIR=/tmp/predicted-out node node/bind.mjs
   ```
   This places one far-below-touch resting limit buy BTC-USD (never fills, adds no fill). The output `PREDICTED.json` will have `handle`, `order`, and `receipt` fields.
5. **Commit and note commit8**: `git commit -m "..."` and note the first 8 hex chars.
6. **Run bot** (ONCE=1 for smoke mode):
   ```
   ONCE=1 CT_API_KEY=... RACE_COMMIT8=abcdef12 node node/bot.mjs
   ```
   This runs one evaluation cycle and exits. State is persisted at `.bot-state.json` next to the bot.
7. **Sandbox mode**: `main.ts` copies `PREDICTED.json` from `MAKEFUN_BOT_DIR` to `MAKEFUN_OUTPUT_DIR`. The sandbox runs with `env_secrets: false` and no network — live trading runs on your own machine with `CT_API_KEY` from the environment.

**Critical:** No API keys or secrets are placed in any repo file. The sandbox `main.ts` only copies `PREDICTED.json` to `/output/PREDICTED.json`.

## File map

| File | Purpose |
|---|---|
| `main.ts` | Sandbox entrypoint: copies PREDICTED.json to /output |
| `node/bot.mjs` | Conservative live perps trading bot (SMA momentum, risk caps, rate limits, state persistence) |
| `node/bind.mjs` | Bind-by-receipt helper: computes nonce, places resting limit buy, writes PREDICTED.json |
| `node/package.json` | Project config: scripts bind/bot/check, type module, no dependencies |
| `PREDICTED.json` | Placeholder receipt (handle filled by bind before submission) |
| `README.md` | This file |
| `LICENSE` | MIT license |
| `.gitignore` | node/.bot-state.json, .bot-state.json, .env, node_modules/, *.log |
| `bot.states` | Persisted state directory (not tracked) |