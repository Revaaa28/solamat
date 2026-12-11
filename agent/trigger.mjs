// SOLamat trigger engine — compound rug trigger.
//
// A claim fires ONLY when ALL legs agree inside the policy window.
// This is the anti-gaming core: a single small dump cannot fake a rug,
// because reserve (actual liquidity) must collapse together with price,
// and sell pressure must dominate the pool's recent trades.
//
// Inputs are CoinGecko (GeckoTerminal) pool attributes:
//   baseline: { reserveUsd, priceUsd } captured when the policy starts
//   current:  { reserveUsd, priceUsd, sells, buys } latest pool snapshot
//   policy:   { reserveDropPct, priceDropPct, windowMinutes, startedAtMs }
//   nowMs:    evaluation time
//
// Returns { triggered: boolean, expired: boolean, reasons: string[] }

export function evaluateTrigger(policy, baseline, current, nowMs) {
  const reasons = [];
  const windowMs = policy.windowMinutes * 60_000;
  const elapsedMs = nowMs - policy.startedAtMs;

  if (elapsedMs > windowMs) {
    return { triggered: false, expired: true, reasons: ["policy window ended"] };
  }
  if (!baseline || !current || baseline.reserveUsd <= 0 || baseline.priceUsd <= 0) {
    return { triggered: false, expired: false, reasons: ["missing baseline or current data"] };
  }

  const reserveDropPct = ((baseline.reserveUsd - current.reserveUsd) / baseline.reserveUsd) * 100;
  const priceDropPct = ((baseline.priceUsd - current.priceUsd) / baseline.priceUsd) * 100;
  const totalTrades = (current.sells ?? 0) + (current.buys ?? 0);
  const sellSharePct = totalTrades > 0 ? ((current.sells ?? 0) / totalTrades) * 100 : 0;

  const reserveLeg = reserveDropPct >= policy.reserveDropPct;
  const priceLeg = priceDropPct >= policy.priceDropPct;
  const sellLeg = totalTrades >= 10 && sellSharePct >= 60;

  reasons.push(`reserve drop ${reserveDropPct.toFixed(1)}% (need >= ${policy.reserveDropPct}%)`);
  reasons.push(`price drop ${priceDropPct.toFixed(1)}% (need >= ${policy.priceDropPct}%)`);
  reasons.push(`sell share ${sellSharePct.toFixed(1)}% of ${totalTrades} trades (need >= 60% of >= 10)`);

  return { triggered: reserveLeg && priceLeg && sellLeg, expired: false, reasons };
}
