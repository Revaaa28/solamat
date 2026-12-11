// SOLamat monitoring agent (keeper).
//
// Watches active policies: polls CoinGecko pool data, evaluates the compound
// trigger, and pays the claim on-chain the moment a rug is confirmed.
// Nobody files a claim — the payout is automatic.
//
// Data source: CoinGecko API (Analyst). Two modes:
//   - shipped code: env COINGECKO_API_KEY -> pro-api.coingecko.com directly
//   - our deployment: CG_HELPER=path to cg_get.py (key stays in Secure Vault)
//
// Usage: node agent/monitor.mjs [--once] [--dry-run]
// Policies registry: agent/policies.json (see policies.example.json)
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { evaluateTrigger } from "./trigger.mjs";
import {
  createSolanaRpc, createSolanaRpcSubscriptions, createKeyPairSignerFromBytes,
  createTransactionMessage, pipe, setTransactionMessageFeePayerSigner,
  appendTransactionMessageInstruction, setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners, sendAndConfirmTransactionFactory,
  getSignatureFromTransaction,
} from "@solana/kit";
import { loadProgramId, pda, SEEDS, ixPayClaim, ixExpirePolicy } from "../client/program-lib.mjs";

const DRY_RUN = process.argv.includes("--dry-run");
const ONCE = process.argv.includes("--once");
const POLL_MS = Number(process.env.POLL_MS || 60_000);
const RPC_URL = process.env.RPC_URL || "https://api.devnet.solana.com";
const REGISTRY = new URL("./policies.json", import.meta.url);

async function cgGet(path) {
  if (process.env.CG_HELPER) {
    const out = execFileSync("python3", [process.env.CG_HELPER, path], { encoding: "utf8", timeout: 60_000 });
    return JSON.parse(out);
  }
  const key = process.env.COINGECKO_API_KEY;
  if (!key) throw new Error("set COINGECKO_API_KEY (or CG_HELPER in our deployment)");
  const res = await fetch(`https://pro-api.coingecko.com${path}`, {
    headers: { "x-cg-pro-api-key": key, accept: "application/json" },
  });
  if (!res.ok) throw new Error(`CoinGecko ${res.status}`);
  return res.json();
}

export async function fetchPool(poolAddress) {
  const d = await cgGet(`/api/v3/onchain/networks/solana/pools/${poolAddress}`);
  const a = d.data.attributes;
  return {
    name: a.name,
    reserveUsd: Number(a.reserve_in_usd),
    priceUsd: Number(a.base_token_price_usd),
    buys: a.transactions?.m5?.buys ?? 0,
    sells: a.transactions?.m5?.sells ?? 0,
  };
}

const rpc = createSolanaRpc(RPC_URL);
const rpcSubs = createSolanaRpcSubscriptions(RPC_URL.replace("https://", "wss://"));
const sendAndConfirm = sendAndConfirmTransactionFactory({ rpc, rpcSubscriptions: rpcSubs });

async function keeperSigner() {
  if (process.env.KEEPER_SECRET_JSON) {
    return createKeyPairSignerFromBytes(Uint8Array.from(JSON.parse(process.env.KEEPER_SECRET_JSON)));
  }
  const path = process.env.KEEPER_KEYPAIR || new URL("../keeper.json", import.meta.url).pathname;
  const secret = Uint8Array.from(JSON.parse(readFileSync(path, "utf8")));
  return createKeyPairSignerFromBytes(secret);
}

async function sendIx(ix, signer, label) {
  if (DRY_RUN) { console.log(`[dry-run] would send ${label}`); return "dry-run"; }
  const { value: latest } = await rpc.getLatestBlockhash().send();
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayerSigner(signer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(latest, m),
    (m) => appendTransactionMessageInstruction(ix, m),
  );
  const tx = await signTransactionMessageWithSigners(message);
  await sendAndConfirm(tx, { commitment: "confirmed" });
  const sig = getSignatureFromTransaction(tx);
  console.log(`${label}: ${sig}`);
  return sig;
}

function loadRegistry() {
  if (!existsSync(REGISTRY)) return [];
  return JSON.parse(readFileSync(REGISTRY, "utf8"));
}
function saveRegistry(policies) {
  writeFileSync(REGISTRY, JSON.stringify(policies, null, 2));
}

async function tick() {
  const policies = loadRegistry();
  const programId = await loadProgramId();
  const [configPda] = await pda(programId, SEEDS.config);
  const [vaultPda] = await pda(programId, SEEDS.vault);
  const keeper = await keeperSigner();
  let changed = false;

  for (const pol of policies) {
    if (pol.status !== "active") continue;
    const current = await fetchPool(pol.pool);
    const verdict = evaluateTrigger(
      { reserveDropPct: pol.reserveDropPct, priceDropPct: pol.priceDropPct, windowMinutes: pol.windowMinutes, startedAtMs: pol.startedAtMs },
      { reserveUsd: pol.baselineReserveUsd, priceUsd: pol.baselinePriceUsd },
      current,
      Date.now(),
    );
    console.log(`[${new Date().toISOString()}] ${current.name} pool=${pol.pool.slice(0, 8)}… reserve=$${current.reserveUsd.toFixed(0)} price=$${current.priceUsd} -> ${verdict.triggered ? "RUG CONFIRMED" : verdict.expired ? "expired" : "healthy"} (${verdict.reasons.join("; ")})`);

    const [policyPda] = await pda(programId, SEEDS.policy(pol.buyer, pol.pool));
    if (verdict.triggered) {
      pol.claimTx = await sendIx(
        ixPayClaim(programId, keeper.address, configPda, vaultPda, policyPda, pol.buyer),
        keeper, `PAY CLAIM to ${pol.buyer}`,
      );
      pol.status = "claimed";
      changed = true;
    } else if (verdict.expired) {
      pol.expireTx = await sendIx(ixExpirePolicy(programId, policyPda), keeper, "expire policy");
      pol.status = "expired";
      changed = true;
    }
  }
  if (changed) saveRegistry(policies);
}

export function startAgent() {
  const run = () => tick().catch((e) => console.error("tick error:", e.message));
  run();
  return setInterval(run, POLL_MS);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  await tick();
  if (!ONCE) setInterval(() => tick().catch((e) => console.error("tick error:", e.message)), POLL_MS);
}
