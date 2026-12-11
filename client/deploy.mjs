// Deploy the SOLamat vault program via kit RPC with per-chunk retries.
// (solana CLI deploy fails here: chunked buffer writes exhaust retries through
// the egress proxy. This script writes the same loader-v3 buffer itself.)
import {
  createSolanaRpc, createSolanaRpcSubscriptions,
  generateKeyPairSigner, createKeyPairSignerFromBytes,
  createTransactionMessage, pipe, setTransactionMessageFeePayerSigner,
  appendTransactionMessageInstructions, setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners, sendAndConfirmTransactionFactory,
  getSignatureFromTransaction, address, getAddressEncoder,
  getProgramDerivedAddress, AccountRole,
} from "@solana/kit";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";

const RPC_URL = process.env.RPC_URL || "https://api.devnet.solana.com";
const rpc = createSolanaRpc(RPC_URL);
const rpcSubs = createSolanaRpcSubscriptions(RPC_URL.replace("https://", "wss://"));
const sendAndConfirm = sendAndConfirmTransactionFactory({ rpc, rpcSubscriptions: rpcSubs });

const LOADER = address("BPFLoaderUpgradeab1e11111111111111111111111");
const SYSTEM = address("11111111111111111111111111111111");
const RENT_SYSVAR = address("SysvarRent111111111111111111111111111111111");
const CLOCK_SYSVAR = address("SysvarC1ock11111111111111111111111111111111");
const meta = (addr, role) => ({ address: addr, role });

async function signerFromFile(path) {
  const secret = Uint8Array.from(JSON.parse(readFileSync(path, "utf8")));
  return createKeyPairSignerFromBytes(secret);
}

async function send(instructions, payerSigner, extraSigners = [], label = "") {
  for (let attempt = 1; attempt <= 8; attempt++) {
    try {
      const { value: latest } = await rpc.getLatestBlockhash().send();
      const message = pipe(
        createTransactionMessage({ version: 0 }),
        (m) => setTransactionMessageFeePayerSigner(payerSigner, m),
        (m) => setTransactionMessageLifetimeUsingBlockhash(latest, m),
        (m) => appendTransactionMessageInstructions(instructions, m),
      );
      const tx = await signTransactionMessageWithSigners(message);
      await sendAndConfirm(tx, { commitment: "confirmed" });
      if (label) console.log(label, getSignatureFromTransaction(tx));
      return getSignatureFromTransaction(tx);
    } catch (e) {
      if (attempt === 8) throw e;
      console.log(`retry ${attempt} (${label}): ${String(e.message || e).slice(0, 120)}`);
      await new Promise((r) => setTimeout(r, 2000 * attempt));
    }
  }
}

const payer = await signerFromFile("test-payer.json");
const programSigner = await signerFromFile("program/target/deploy/solamat_vault-keypair.json");
const programId = programSigner.address;
const elf = readFileSync("program/target/deploy/solamat_vault.so");
console.log("program:", programId, "elf bytes:", elf.length);
console.log("elf sha256:", createHash("sha256").update(elf).digest("hex").slice(0, 16));

// Already deployed?
const existing = await rpc.getAccountInfo(programId).send();
if (existing.value) {
  console.log("program account already exists, owner:", existing.value.owner);
  process.exit(0);
}

// 1) Buffer account: 37-byte header + ELF
const buffer = await generateKeyPairSigner();
const bufferSpace = 37 + elf.length;
const bufferRent = await rpc.getMinimumBalanceForRentExemption(BigInt(bufferSpace)).send();
console.log("buffer:", buffer.address, "rent SOL:", Number(bufferRent) / 1e9);

const createAccountIx = (from, newAccountSigner, lamports, space, owner) => {
  const data = new DataView(new ArrayBuffer(52));
  data.setUint32(0, 0, true); // CreateAccount
  data.setBigUint64(4, BigInt(lamports), true);
  data.setBigUint64(12, BigInt(space), true);
  new Uint8Array(data.buffer).set(getAddressEncoder().encode(owner), 20);
  return {
    programAddress: SYSTEM,
    accounts: [meta(from, AccountRole.WRITABLE_SIGNER), { address: newAccountSigner.address, role: AccountRole.WRITABLE_SIGNER, signer: newAccountSigner }],
    data: new Uint8Array(data.buffer),
  };
};

await send([
  createAccountIx(payer.address, buffer, bufferRent, bufferSpace, LOADER),
  {
    programAddress: LOADER,
    accounts: [meta(buffer.address, AccountRole.WRITABLE), meta(payer.address, AccountRole.READONLY_SIGNER)],
    data: new Uint8Array([0, 0, 0, 0]), // InitializeBuffer
  },
], payer, [], "buffer created+initialized");

// 2) Write ELF in chunks
const CHUNK = 900;
let written = 0;
for (let offset = 0; offset < elf.length; offset += CHUNK) {
  const slice = elf.subarray(offset, Math.min(offset + CHUNK, elf.length));
  const data = new DataView(new ArrayBuffer(4 + 4 + 8 + slice.length));
  data.setUint32(0, 1, true); // Write
  data.setUint32(4, offset, true);
  data.setBigUint64(8, BigInt(slice.length), true);
  new Uint8Array(data.buffer).set(slice, 16);
  await send([{
    programAddress: LOADER,
    accounts: [meta(buffer.address, AccountRole.WRITABLE), meta(payer.address, AccountRole.READONLY_SIGNER)],
    data: new Uint8Array(data.buffer),
  }], payer, [], "");
  written += slice.length;
  if (written % (CHUNK * 20) < CHUNK || written === elf.length) {
    console.log(`written ${written}/${elf.length}`);
  }
}

// 3) Verify buffer contents
const bufInfo = await rpc.getAccountInfo(buffer.address, { encoding: "base64" }).send();
const bufData = Buffer.from(bufInfo.value.data[0], "base64");
const onChainElf = bufData.subarray(37);
const match = Buffer.compare(Buffer.from(elf), onChainElf) === 0;
console.log("buffer ELF match:", match);
if (!match) { console.error("buffer mismatch — aborting deploy"); process.exit(1); }

// 4) Program account (36 bytes) + DeployWithMaxDataLen
const programRent = await rpc.getMinimumBalanceForRentExemption(36n).send();
const [programData] = await getProgramDerivedAddress({
  programAddress: LOADER,
  seeds: [getAddressEncoder().encode(programId)],
});
console.log("programdata PDA:", programData);

const deployData = new DataView(new ArrayBuffer(12));
deployData.setUint32(0, 2, true); // DeployWithMaxDataLen
deployData.setBigUint64(4, BigInt(elf.length), true);

await send([
  createAccountIx(payer.address, programSigner, programRent, 36, LOADER),
  {
    programAddress: LOADER,
    accounts: [
      meta(payer.address, AccountRole.WRITABLE_SIGNER),
      meta(programData, AccountRole.WRITABLE),
      meta(programId, AccountRole.WRITABLE),
      meta(buffer.address, AccountRole.WRITABLE),
      meta(RENT_SYSVAR, AccountRole.READONLY),
      meta(CLOCK_SYSVAR, AccountRole.READONLY),
      meta(SYSTEM, AccountRole.READONLY),
      meta(payer.address, AccountRole.READONLY_SIGNER),
    ],
    data: new Uint8Array(deployData.buffer),
  },
], payer, [], "DEPLOYED");

const progInfo = await rpc.getAccountInfo(programId).send();
console.log("program account owner:", progInfo.value.owner, "executable:", progInfo.value.executable);
