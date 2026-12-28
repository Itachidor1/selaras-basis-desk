# Selaras Basis Desk — delta-neutral spot-perp basis carry, 3 pairs, funding-gated

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![make.fun bounty](https://img.shields.io/badge/make.fun-predicted--crypto--week--02-blue)](https://make.fun/c/predicted-crypto-week-02)
[![predicted.gg](https://img.shields.io/badge/predicted.gg-live%20paper%20race-teal)](https://predicted.gg/)

Live crypto paper bot for make.fun
[predicted-crypto-week-02](https://make.fun/c/predicted-crypto-week-02)
(predicted.gg, Witnessed Ghost League). Scored by annualized
MPPM(gamma = 10) over the 8 UTC calendar-day splits of the seven-day race
window; paid places (top 50 of the $250 pot) require MPPM > 0, and one
liquidation scores the -100 floor.

## Strategy

Gamma 10 punishes variance quadratically, so this bot optimizes for small,
steady, near-zero-variance excess return rather than directional PnL:

- **Delta-neutral basis pairs** on BTC, ETH and SOL: long the spot coin
  (`<BASE>-USD`, paid in full, no funding) and short the same notional of
  `<BASE>-PERP.HYPERLIQUID`. Price moves cancel; the return stream is the
  hourly perp funding paid to shorts while funding is positive
  (Hyperliquid baseline +0.00125%/hour ≈ +0.03%/day on perp notional).
- **Funding gate** (live Hyperliquid `metaAndAssetCtxs`): pair size scales
  with the funding rate — ≥0.002%/h → 18% of equity per leg, ≥0.0008%/h →
  14%, thin positive → 7%, negative funding → pair closed. If the funding
  feed is unreachable, existing pairs are held and nothing opens blind.
- **Volatility brake**: 24h realized vol (Kraken 15m closes) above 6%
  daily halves a pair's target, above 10% quarters it — basis risk grows
  with vol, so size shrinks.
- **Hard caps**: 45% of equity total spot, 18% per leg, $2,000 order
  chunks (2% of starting equity, far under the 25% venue per-order cap).
  Perp gross never exceeds spot held; effective leverage < 0.5x, so
  liquidation is structurally out of reach.
- **Drawdown brakes** (each UTC day is one MPPM split): flatten + 6h
  cooldown on a 0.35% peak drawdown; flatten + halt to the next UTC day
  below -0.25% day PnL; lock a green day in its last 45 minutes above
  +0.12%; flatten 15 minutes before race end.
- **Hedge maintenance**: $500 minimum rebalance delta keeps each hedge
  ratio near 1.0 without churn; fees and funding drag punish flipping.

## Running

- `main.py` — grading-sandbox entrypoint (stdlib only, offline): copies
  `PREDICTED.json` to `/output/PREDICTED.json`.
- `node/bind.mjs` — places the far-below-touch bind order and writes
  `PREDICTED.json` (env: `CT_API_KEY`, `MAKEFUN_ACCOUNT_ID`,
  `PREDICTED_AGENT_ID`, `PREDICTED_AGENT_HANDLE`).
- `node/bot.mjs` — one idempotent live tick against
  `https://api.predicted.gg`, tagging every order `mf1.<commit8>.<n>`.
  Prices from Kraken public 15m OHLC, funding from Hyperliquid's public
  info API (predicted.gg serves no quotes). Credentials and state live
  outside the repo in mode-600 files; no secrets are committed.

License: MIT (see `LICENSE`).
