# SOLamat — Rug cover that pays

**Parametric rug insurance for Solana memecoins.** You pay a small premium into an on-chain vault. A monitoring agent watches your pool through the **CoinGecko API** around the clock. If liquidity, price and sell pressure collapse together — a real rug, not a dip — the vault pays your cover straight to your wallet. No claim form, no begging, no team wallet.

Built solo for the **Long Tail hackathon** (Solana × CoinGecko API × Superteam), Consumer Apps track. Live on Solana **devnet**.

- Program: [`bHNEGoStSc2DcK6UvWgYPdp7DW4jmNs8S3bQJfpJgQg`](https://explorer.solana.com/address/bHNEGoStSc2DcK6UvWgYPdp7DW4jmNs8S3bQJfpJgQg?cluster=devnet)
- Vault PDA: `Ca7b6rXcXiqw2PBxXP3y2MMVQ4ciV3RcYj8sRwoDs8go`

![SOLamat app](docs/app-desktop.png)

## How it works

1. **Pick a pool, choose cover.** Premium is 10% of cover (cover 0.5 SOL for 24h = 0.05 SOL premium), paid into the vault program in one transaction. Your policy — buyer, pool, cover, window, thresholds — is stored on-chain in a policy PDA.
2. **The agent watches CoinGecko data.** Every minute it reads the pool's reserve, price and trade flow and compares them to the baseline captured when your policy started.
3. **Rug = automatic payout.** The compound trigger needs **all three legs** inside your window:
   - reserve (liquidity) drops ≥ 80%, **and**
   - price drops ≥ 70%, **and**
   - sells dominate ≥ 60% of the pool's recent trades (≥ 10 trades).

   A price-only dump does **not** pay — that's the anti-gaming core. Existing rug-cover products trigger on price alone, which a single wallet can fake. SOLamat requires the liquidity itself to be gone.

## How CoinGecko API is used

CoinGecko data is the product's engine, not a display layer:

- `GET /api/v3/onchain/networks/solana/trending_pools` — the live pool shelf users buy cover on (reserve, price, price change, volume, buys/sells per window).
- `GET /api/v3/onchain/networks/solana/pools/{address}` — the monitoring agent's oracle: `reserve_in_usd`, `base_token_price_usd`, and per-window `transactions` (buys/sells) feed the compound trigger every minute.
- The baseline for every policy (reserve + price at purchase) is captured from CoinGecko at buy time, so trigger math is anchored to the same source that later judges the rug.

Every screen that shows this data carries the attribution **"Data by CoinGecko API"**.

## How Solana is used

- **Native Rust program** (no Anchor) with PDA vault + policy accounts — premiums and reserves live in the program, not a settlement wallet.
- `Initialize` creates config + vault PDAs and records the keeper (monitoring agent) key.
- `BuyPolicy` enforces premium = cover/10 on-chain and writes the policy terms into a policy PDA.
- `PayClaim` is keeper-only, checks the policy is active and the buyer matches, and moves cover from vault to buyer. Double claims and non-keeper claims are rejected by the program.
- `ExpirePolicy` closes policies after their window.
- Users connect Phantom and sign the buy transaction themselves; the agent only ever signs claim/expire.

## Proof on devnet (real transactions)

| Step | Transaction |
| --- | --- |
| Deploy program | [`2TeQYLaP…cqLiYg`](https://explorer.solana.com/tx/2TeQYLaPkQHSgyD4PCdiz4gxvpFe88x6tApYXFLYShVL7aLQbWuvHPW6DWUnauKS3YvBVDovuDcR8RXuAYcqLiYg?cluster=devnet) |
| Seed vault 0.9 SOL | [`4yxEPcTL…Bwsen`](https://explorer.solana.com/tx/4yxEPcTLGdT6nNo7TYdjDXAwBZqwPFRcvRb4HFrTeLqE1HwKurbcvp2vRS7LZEc5D9xZgTrgEZEXiLBm4iiBwsen?cluster=devnet) |
| Buy policy (cover 0.5 SOL) | [`5sTtVscJ…ZdU`](https://explorer.solana.com/tx/5sTtVscJXYwKZ5b3HrsoJYQFE8S5Zb6fKBHyU3NZtvhZ6R9nFHoifesTGPkFnFAgYSQi1H7wziKzCXZiJRqLxZdU?cluster=devnet) |
| Claim paid (+0.5 SOL) | [`34WKfuDD…LuBXi`](https://explorer.solana.com/tx/34WKfuDDq4w7P3SMy6Lsd8SZgVwTu8mctYwMkhzFqcT87emXjkrhV84HH1BW6i8UigRrnz5Cc3pTQwjtmcrLuBXi?cluster=devnet) |
| Live monitored policy (Punch/SOL pool) | [`57qB3Ewd…uci8`](https://explorer.solana.com/tx/57qB3EwdnRPojMTqNuEj5HSpaK4k1hoENWbEg9frbDJaJGGykBysH7QhYABGFMTWBwEEze2hvEoQGFnyEgBLuci8?cluster=devnet) |

Double-claim rejection was verified on devnet and in the LiteSVM lifecycle test.

## Screenshots

| Desktop | Mobile |
| --- | --- |
| ![Desktop](docs/app-desktop.png) | ![Mobile](docs/app-mobile.png) |

## Run it

```bash
npm install
cp .env.example .env   # add your COINGECKO_API_KEY
npm run web            # http://localhost:8787
npm run agent          # monitoring agent (needs keeper.json — see below)
```

Tests (no funds needed):

```bash
npm run test:trigger    # compound trigger: rug pays, price-only dump does not (6 cases)
npm run test:lifecycle  # full program lifecycle in LiteSVM (in-process Solana VM)
```

Rebuild the program (optional — the devnet deployment above is live):

```bash
cd program && cargo build-sbf
```

## Layout

- `program/` — native Rust vault program (`src/lib.rs`)
- `agent/` — `trigger.mjs` (compound trigger + tests), `monitor.mjs` (keeper agent)
- `client/` — program client helpers, deploy script, devnet lifecycle proof
- `web/` — zero-dependency Node server + single-page app (EN/Bahasa)

## Honest limits

- Devnet only; cover is denominated in SOL and capped by vault reserves.
- The keeper is a single agent key (checked on-chain against config). A production version would decentralize the oracle/keeper and price premiums by pool risk.
- Trigger thresholds are fixed at 80/70 for the demo; the program stores them per policy, so risk-based pricing is a parameter change, not a rewrite.

Data by CoinGecko API.
