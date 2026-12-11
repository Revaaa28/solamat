// SOLamat lifecycle test on LiteSVM (in-process Solana VM), @solana/kit stack.
import { LiteSVM } from "litesvm";
import {
  generateKeyPairSigner, createTransactionMessage, pipe,
  setTransactionMessageFeePayerSigner, appendTransactionMessageInstruction,
  signTransactionMessageWithSigners,
  lamports,
} from "@solana/kit";
import {
  loadProgramId, pda, SEEDS,
  ixInitialize, ixBuyPolicy, ixPayClaim, ixExpirePolicy, ixTransfer,
} from "./program-lib.mjs";
import { readFileSync } from "node:fs";

const SOL = 1_000_000_000n;
const svm = new LiteSVM();
const programId = await loadProgramId();
svm.addProgramFromFile(programId, "program/target/deploy/solamat_vault.so");
console.log("program loaded:", programId);

const keeper = await generateKeyPairSigner();
const buyer = await generateKeyPairSigner();
svm.airdrop(keeper.address, lamports(10n * SOL));
svm.airdrop(buyer.address, lamports(10n * SOL));

async function send(ix, payerSigner) {
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayerSigner(payerSigner, m),
    (m) => svm.setTransactionMessageLifetimeUsingLatestBlockhash(m),
    (m) => appendTransactionMessageInstruction(ix, m),
  );
  const tx = await signTransactionMessageWithSigners(message);
  const res = svm.sendTransaction(tx);
  if (res && typeof res.err === "function" && res.err()) {
    let logs = [];
    try { logs = res.meta().logs(); } catch { try { logs = res.logs(); } catch {} }
    throw new Error(`tx failed: ${JSON.stringify(res.err())} logs=${JSON.stringify(logs)}`);
  }
  return res;
}
const bal = (addr) => svm.getBalance(addr) ?? 0n;
const status = (addr) => svm.getAccount(addr)?.data[0];

const [configPda] = await pda(programId, SEEDS.config);
const [vaultPda] = await pda(programId, SEEDS.vault);
const poolSigner = await generateKeyPairSigner();
const [policyPda] = await pda(programId, SEEDS.policy(buyer.address, poolSigner.address));

// 1) Initialize
await send(ixInitialize(programId, keeper.address, configPda, vaultPda), keeper);
console.log("initialize: ok, vault =", vaultPda);

// 2) Seed vault with cover reserves
await send(ixTransfer(keeper.address, vaultPda, 2n * SOL), keeper);
console.log("vault seeded: balance =", Number(bal(vaultPda)) / 1e9, "SOL");

// 3) Buy policy: cover 0.5 SOL (premium auto 0.05), window 3600s
const buyerBefore = bal(buyer.address);
await send(ixBuyPolicy(programId, buyer.address, vaultPda, policyPda, poolSigner.address, {
  cover: SOL / 2n, windowSecs: 3600n, reserveDropPct: 80, priceDropPct: 70,
}), buyer);
console.log(`buy policy: status=${status(policyPda)} (0=active), buyer spent ${Number(buyerBefore - bal(buyer.address)) / 1e9} SOL`);

// 4) Pay claim
const buyerPreClaim = bal(buyer.address);
await send(ixPayClaim(programId, keeper.address, configPda, vaultPda, policyPda, buyer.address), keeper);
console.log(`claim: buyer +${Number(bal(buyer.address) - buyerPreClaim) / 1e9} SOL, status=${status(policyPda)} (1=claimed)`);

// 5) Double claim must fail
let doubleClaimFailed = false;
try {
  await send(ixPayClaim(programId, keeper.address, configPda, vaultPda, policyPda, buyer.address), keeper);
} catch { doubleClaimFailed = true; }
console.log("double claim rejected:", doubleClaimFailed);

// 6) Non-keeper claim must fail (fresh policy)
const pool3 = await generateKeyPairSigner();
const [policy3Pda] = await pda(programId, SEEDS.policy(buyer.address, pool3.address));
await send(ixBuyPolicy(programId, buyer.address, vaultPda, policy3Pda, pool3.address, {
  cover: SOL / 2n, windowSecs: 3600n, reserveDropPct: 80, priceDropPct: 70,
}), buyer);
let strangerFailed = false;
try {
  await send(ixPayClaim(programId, buyer.address, configPda, vaultPda, policy3Pda, buyer.address), buyer);
} catch { strangerFailed = true; }
console.log("non-keeper claim rejected:", strangerFailed, "| policy3 status:", status(policy3Pda), "(0=active)");

// 7) Expire after window (move LiteSVM clock +2h)
const clock = svm.getClock();
clock.unixTimestamp = clock.unixTimestamp + 7200n;
svm.setClock(clock);
let expired = false;
try {
  await send(ixExpirePolicy(programId, policy3Pda), keeper);
  expired = status(policy3Pda) === 2;
} catch (e) { console.log("expire error:", e.message); }
console.log("expire after window:", expired, "| policy3 status:", status(policy3Pda), "(2=expired)");

const ok = status(policyPda) === 1 && doubleClaimFailed && strangerFailed && expired;
console.log(ok ? "LIFECYCLE (LiteSVM): PASS" : "LIFECYCLE (LiteSVM): FAIL");
process.exit(ok ? 0 : 1);
