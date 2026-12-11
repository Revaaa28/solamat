// Trigger engine tests — run: node trigger.test.mjs
import { evaluateTrigger } from "./trigger.mjs";

const policy = { reserveDropPct: 80, priceDropPct: 70, windowMinutes: 60, startedAtMs: 1_000_000 };
const baseline = { reserveUsd: 100_000, priceUsd: 1.0 };
let pass = 0, fail = 0;
function check(name, got, want) {
  const ok = got.triggered === want;
  console.log(`${ok ? "PASS" : "FAIL"} ${name} -> triggered=${got.triggered} [${got.reasons.join("; ")}]`);
  ok ? pass++ : fail++;
}

// Full rug: reserve -85%, price -75%, sells dominate -> claim
check("full rug", evaluateTrigger(policy, baseline,
  { reserveUsd: 15_000, priceUsd: 0.25, sells: 90, buys: 10 }, 1_600_000), true);

// Price-only dump (the $INSURED/Protec trigger): reserve intact -> NO claim
check("price-only dump", evaluateTrigger(policy, baseline,
  { reserveUsd: 95_000, priceUsd: 0.2, sells: 90, buys: 10 }, 1_600_000), false);

// Reserve pulled but price holds (LP migration) -> NO claim
check("reserve-only pull", evaluateTrigger(policy, baseline,
  { reserveUsd: 10_000, priceUsd: 0.95, sells: 50, buys: 50 }, 1_600_000), false);

// Small dump, thin trades -> NO claim (anti-gaming)
check("small dump thin trades", evaluateTrigger(policy, baseline,
  { reserveUsd: 12_000, priceUsd: 0.2, sells: 4, buys: 1 }, 1_600_000), false);

// Healthy pool -> NO claim
check("healthy pool", evaluateTrigger(policy, baseline,
  { reserveUsd: 120_000, priceUsd: 1.3, sells: 40, buys: 60 }, 1_600_000), false);

// After window -> expired, never triggered
const late = evaluateTrigger(policy, baseline,
  { reserveUsd: 1_000, priceUsd: 0.01, sells: 99, buys: 1 }, 1_000_000 + 61 * 60_000);
console.log(`${!late.triggered && late.expired ? "PASS" : "FAIL"} expired window -> triggered=${late.triggered} expired=${late.expired}`);
(!late.triggered && late.expired) ? pass++ : fail++;

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
