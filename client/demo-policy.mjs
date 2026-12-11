// Buy a real monitored policy: cover on a live CoinGecko trending pool,
// baseline captured from CoinGecko at purchase, registered for the agent.
import {
  createSolanaRpc, createSolanaRpcSubscriptions, createKeyPairSignerFromBytes,
  createTransactionMessage, pipe, setTransactionMessageFeePayerSigner,
  appendTransactionMessageInstruction, setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners, sendAndConfirmTransactionFactory,
  getSignatureFromTransaction,
} from "@solana/kit";
import { loadProgramId, pda, SEEDS, ixBuyPolicy } from "./program-lib.mjs";
import { fetchPool } from "../agent/monitor.mjs";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const RPC_URL = process.env.RPC_URL || "https://api.devnet.solana.com";
const rpc = createSolanaRpc(RPC_URL);
const rpcSubs = createSolanaRpcSubscriptions(RPC_URL.replace("https://", "wss://"));
const sendAndConfirm = sendAndConfirmTransactionFactory({ rpc, rpcSubscriptions: rpcSubs });
const SOL = 1_000_000_000n;

const POOL = process.argv[2] || "A6KHMiFzn9AM7VKBtVP4fZNY9bCo2jP63R9dphaW1vrq"; // Punch / SOL trending
const live = await fetchPool(POOL);
console.log("live pool:", live);

const buyerSecret = Uint8Array.from(JSON.parse(readFileSync("buyer.json", "utf8")));
const buyer = await createKeyPairSignerFromBytes(buyerSecret);
const programId = await loadProgramId();
const [vaultPda] = await pda(programId, SEEDS.vault);
const [policyPda] = await pda(programId, SEEDS.policy(buyer.address, POOL));

const ix = ixBuyPolicy(programId, buyer.address, vaultPda, policyPda, POOL, {
  cover: SOL / 2n, windowSecs: 86400n, reserveDropPct: 80, priceDropPct: 70,
});
const { value: latest } = await rpc.getLatestBlockhash().send();
const message = pipe(
  createTransactionMessage({ version: 0 }),
  (m) => setTransactionMessageFeePayerSigner(buyer, m),
  (m) => setTransactionMessageLifetimeUsingBlockhash(latest, m),
  (m) => appendTransactionMessageInstruction(ix, m),
);
const tx = await signTransactionMessageWithSigners(message);
await sendAndConfirm(tx, { commitment: "confirmed" });
const sig = getSignatureFromTransaction(tx);
console.log("buy policy tx:", sig);

const registryPath = new URL("../agent/policies.json", import.meta.url);
const policies = existsSync(registryPath) ? JSON.parse(readFileSync(registryPath, "utf8")) : [];
policies.push({
  buyer: buyer.address, pool: POOL, poolName: live.name,
  coverSol: 0.5, windowMinutes: 1440, reserveDropPct: 80, priceDropPct: 70,
  baselineReserveUsd: live.reserveUsd, baselinePriceUsd: live.priceUsd,
  startedAtMs: Date.now(), buyTx: sig, status: "active",
  registeredAt: new Date().toISOString(),
});
writeFileSync(registryPath, JSON.stringify(policies, null, 2));
console.log("registered for monitoring agent");
