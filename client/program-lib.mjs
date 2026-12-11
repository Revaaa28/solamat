// SOLamat program client helpers — built on @solana/kit (matches LiteSVM 1.x
// and works against any Solana RPC for devnet/mainnet use).
import {
  address, getProgramDerivedAddress, getAddressEncoder,
  createKeyPairSignerFromBytes, AccountRole,
} from "@solana/kit";
import { readFileSync } from "node:fs";

export const PROGRAM_KEYPAIR_PATH =
  new URL("../program/target/deploy/solamat_vault-keypair.json", import.meta.url);

export const SYSTEM_PROGRAM = address("11111111111111111111111111111111");

export const DEFAULT_PROGRAM_ID = "bHNEGoStSc2DcK6UvWgYPdp7DW4jmNs8S3bQJfpJgQg";

let _programId = null;
export async function loadProgramId() {
  if (_programId) return _programId;
  if (process.env.PROGRAM_ID) {
    _programId = address(process.env.PROGRAM_ID);
    return _programId;
  }
  try {
    const secret = Uint8Array.from(JSON.parse(readFileSync(PROGRAM_KEYPAIR_PATH, "utf8")));
    const signer = await createKeyPairSignerFromBytes(secret);
    _programId = signer.address;
  } catch {
    _programId = address(DEFAULT_PROGRAM_ID);
  }
  return _programId;
}

const enc = getAddressEncoder();
const utf8 = (s) => new TextEncoder().encode(s);
export async function pda(programId, seeds) {
  const [pdaAddress, bump] = await getProgramDerivedAddress({
    programAddress: programId,
    seeds: seeds.map((s) => (typeof s === "string" ? utf8(s) : s)),
  });
  return [pdaAddress, bump];
}

export const SEEDS = {
  config: ["config"],
  vault: ["solamat-vault"],
  policy: (buyerAddr, poolAddr) => ["policy", enc.encode(buyerAddr), enc.encode(poolAddr)],
};

const meta = (addr, role) => ({ address: addr, role });

export function ixInitialize(programId, payerAddr, configPda, vaultPda) {
  return {
    programAddress: programId,
    accounts: [
      meta(payerAddr, AccountRole.WRITABLE_SIGNER),
      meta(configPda, AccountRole.WRITABLE),
      meta(vaultPda, AccountRole.WRITABLE),
      meta(SYSTEM_PROGRAM, AccountRole.READONLY),
    ],
    data: new Uint8Array([0]),
  };
}

export function ixBuyPolicy(programId, buyerAddr, vaultPda, policyPda, poolAddr, { cover, windowSecs, reserveDropPct, priceDropPct }) {
  const data = new DataView(new ArrayBuffer(19));
  data.setUint8(0, 1);
  data.setBigUint64(1, BigInt(cover), true);
  data.setBigInt64(9, BigInt(windowSecs), true);
  data.setUint8(17, reserveDropPct);
  data.setUint8(18, priceDropPct);
  return {
    programAddress: programId,
    accounts: [
      meta(buyerAddr, AccountRole.WRITABLE_SIGNER),
      meta(vaultPda, AccountRole.WRITABLE),
      meta(policyPda, AccountRole.WRITABLE),
      meta(poolAddr, AccountRole.READONLY),
      meta(SYSTEM_PROGRAM, AccountRole.READONLY),
    ],
    data: new Uint8Array(data.buffer),
  };
}

export function ixPayClaim(programId, keeperAddr, configPda, vaultPda, policyPda, buyerAddr) {
  return {
    programAddress: programId,
    accounts: [
      meta(keeperAddr, AccountRole.READONLY_SIGNER),
      meta(configPda, AccountRole.READONLY),
      meta(vaultPda, AccountRole.WRITABLE),
      meta(policyPda, AccountRole.WRITABLE),
      meta(buyerAddr, AccountRole.WRITABLE),
    ],
    data: new Uint8Array([2]),
  };
}

export function ixExpirePolicy(programId, policyPda) {
  return {
    programAddress: programId,
    accounts: [meta(policyPda, AccountRole.WRITABLE)],
    data: new Uint8Array([3]),
  };
}

export function ixTransfer(fromSignerAddr, toAddr, lamports) {
  // System program transfer: u32 LE tag 2 + u64 LE lamports
  const data = new DataView(new ArrayBuffer(12));
  data.setUint32(0, 2, true);
  data.setBigUint64(4, BigInt(lamports), true);
  return {
    programAddress: SYSTEM_PROGRAM,
    accounts: [
      meta(fromSignerAddr, AccountRole.WRITABLE_SIGNER),
      meta(toAddr, AccountRole.WRITABLE),
    ],
    data: new Uint8Array(data.buffer),
  };
}
