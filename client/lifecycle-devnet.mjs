// SOLamat lifecycle proof on PUBLIC devnet (kit RPC).
// keeper/buyer keypairs: build/keeper.json + build/buyer.json (created if absent,
// funded from build/test-payer.json). Records every tx signature.
import {
  createSolanaRpc, createSolanaRpcSubscriptions,
  generateKeyPairSigner, createKeyPairSignerFromBytes,
  createTransactionMessage, pipe, setTransactionMessageFeePayerSigner,
  appendTransactionMessageInstruction, setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners, sendAndConfirmTransactionFactory,
  getSignatureFromTransaction, lamports,
} from "@solana/kit";
import {
  loadProgramId, pda, SEEDS,
  ixInitialize, ixBuyPolicy, ixPayClaim, ixTransfer,
} from "./program-lib.mjs";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { execSync } from "node:child_process";

const RPC_URL = process.env.RPC_URL || "https://api.devnet.solana.com";
const WSS_URL = RPC_URL.replace("https://", "wss://").replace("http://", "ws://");
const rpc = createSolanaRpc(RPC_URL);
const rpcSubs = createSolanaRpcSubscriptions(WSS_URL);
const sendAndConfirm = sendAndConfirmTransactionFactory({ rpc, rpcSubscriptions: rpcSubs });
const SOL = 1_000_000_000n;

async function signerFromFile(path) {
  if (!existsSync(path)) {
    execSync(`~/workspace/tools/solana/solana-release/bin/solana-keygen new --no-bip39-passphrase --silent -o ${path}`);
    execSync(`chmod 600 ${path}`);
  }
  const secret = Uint8Array.from(JSON.parse(readFileSync(path, "utf8")));
  return createKeyPairSignerFromBytes(secret);
}

async function send(ix, payerSigner, label) {
  const { value: latest } = await rpc.getLatestBlockhash().send();
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayerSigner(payerSigner, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(latest, m),
    (m) => appendTransactionMessageInstruction(ix, m),
  );
  const tx = await signTransactionMessageWithSigners(message);
  const sig = getSignatureFromTransaction(tx);
  await sendAndConfirm(tx, { commitment: "confirmed" });
  console.log(`${label}: ${sig}`);
  return sig;
}

const programId = await loadProgramId();
console.log("program:", programId);
console.log("rpc:", RPC_URL);

const payer = await signerFromFile("test-payer.json");
const keeper = await signerFromFile("keeper.json");
const buyer = await signerFromFile("buyer.json");
console.log("keeper:", keeper.address);
console.log("buyer:", buyer.address);

const bal = async (addr) => (await rpc.getBalance(addr).send()).value;
console.log("payer balance SOL:", Number(await bal(payer.address)) / 1e9);

// Fund keeper (1 SOL) + buyer (0.3 SOL) from payer if needed
if (await bal(keeper.address) < SOL / 2n) await send(ixTransfer(payer.address, keeper.address, SOL), payer, "fund keeper");
if (await bal(buyer.address) < SOL / 5n) await send(ixTransfer(payer.address, buyer.address, 3n * SOL / 10n), payer, "fund buyer");

const [configPda] = await pda(programId, SEEDS.config);
const [vaultPda] = await pda(programId, SEEDS.vault);
console.log("config PDA:", configPda);
console.log("vault PDA:", vaultPda);

// Initialize only if config account doesn't exist yet
const configInfo = await rpc.getAccountInfo(configPda).send();
if (!configInfo.value) {
  await send(ixInitialize(programId, keeper.address, configPda, vaultPda), keeper, "initialize");
} else {
  console.log("already initialized");
}
if (await bal(vaultPda) < SOL / 2n) {
  await send(ixTransfer(keeper.address, vaultPda, 9n * SOL / 10n), keeper, "seed vault 0.9 SOL");
}
console.log("vault balance SOL:", Number(await bal(vaultPda)) / 1e9);

// Buy policy on a real devnet pool address stand-in: use a fresh pubkey as pool id
const poolSigner = await generateKeyPairSigner();
const [policyPda] = await pda(programId, SEEDS.policy(buyer.address, poolSigner.address));
console.log("pool (stand-in):", poolSigner.address);
console.log("policy PDA:", policyPda);
await send(ixBuyPolicy(programId, buyer.address, vaultPda, policyPda, poolSigner.address, {
  cover: SOL / 2n, windowSecs: 3600n, reserveDropPct: 80, priceDropPct: 70,
}), buyer, "buy policy (cover 0.5 SOL)");

const buyerPreClaim = await bal(buyer.address);
await send(ixPayClaim(programId, keeper.address, configPda, vaultPda, policyPda, buyer.address), keeper, "pay claim");
console.log("buyer received SOL:", Number((await bal(buyer.address)) - buyerPreClaim) / 1e9);

let doubleClaimFailed = false;
try {
  await send(ixPayClaim(programId, keeper.address, configPda, vaultPda, policyPda, buyer.address), keeper, "double claim (must fail)");
} catch { doubleClaimFailed = true; }
console.log("double claim rejected:", doubleClaimFailed);

console.log(doubleClaimFailed ? "DEVNET LIFECYCLE: PASS" : "DEVNET LIFECYCLE: FAIL");
process.exit(doubleClaimFailed ? 0 : 1);
