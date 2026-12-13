// SOLamat web app server — zero-dependency Node.
// Serves the page + JSON APIs:
//   GET /api/pools        live trending Solana pools (CoinGecko API)
//   GET /api/pool/:addr   one pool's live snapshot (CoinGecko API)
//   GET /api/vault        vault balance + program info (Solana devnet RPC)
//   POST /api/policies    register a bought policy for the monitoring agent
//   GET /api/policies     registered policies + status
import { createServer } from "node:http";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createSolanaRpc } from "@solana/kit";
import { loadProgramId, pda, SEEDS } from "../client/program-lib.mjs";

const PORT = Number(process.env.PORT || 8787);
const RPC_URL = process.env.RPC_URL || "https://api.devnet.solana.com";
const rpc = createSolanaRpc(RPC_URL);
const REGISTRY = new URL("../agent/policies.json", import.meta.url);
const SEED = new URL("../agent/policies.seed.json", import.meta.url);
if (!existsSync(REGISTRY) && existsSync(SEED)) {
  writeFileSync(REGISTRY, readFileSync(SEED));
}
const PAGE = new URL("./index.html", import.meta.url);

async function cgGet(path) {
  if (process.env.CG_HELPER) {
    const out = execFileSync("python3", [process.env.CG_HELPER, path], { encoding: "utf8", timeout: 60_000 });
    return JSON.parse(out);
  }
  const key = process.env.COINGECKO_API_KEY;
  if (!key) {
    // Public GeckoTerminal tier (CoinGecko's onchain API) — same data shape,
    // no key. The monitoring agent uses the Analyst key; the hosted demo
    // stays keyless so no credential ever sits on a public host.
    const gtPath = path.replace("/api/v3/onchain", "/api/v2");
    const res = await fetch(`https://api.geckoterminal.com${gtPath}`, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(12_000),
    });
    if (!res.ok) throw new Error(`GeckoTerminal ${res.status}`);
    return res.json();
  }
  const res = await fetch(`https://pro-api.coingecko.com${path}`, {
    headers: { "x-cg-pro-api-key": key, accept: "application/json" },
    signal: AbortSignal.timeout(12_000),
  });
  if (!res.ok) throw new Error(`CoinGecko ${res.status}`);
  return res.json();
}

function poolView(p) {
  const a = p.attributes;
  return {
    address: p.id.replace(/^solana_/, ""),
    name: a.name,
    reserveUsd: Number(a.reserve_in_usd),
    priceUsd: Number(a.base_token_price_usd),
    priceChangeM5: a.price_change_percentage?.m5 ?? null,
    priceChangeH1: a.price_change_percentage?.h1 ?? null,
    volumeH1Usd: Number(a.volume_usd?.h1 ?? 0),
    buysM5: a.transactions?.m5?.buys ?? 0,
    sellsM5: a.transactions?.m5?.sells ?? 0,
    createdAt: a.pool_created_at,
  };
}

let poolsCache = { at: 0, data: null };
const json = (res, code, obj) => {
  res.writeHead(code, { "content-type": "application/json" });
  res.end(JSON.stringify(obj));
};

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://x");
    if (url.pathname === "/" || url.pathname === "/index.html") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      return res.end(readFileSync(PAGE));
    }
    if (url.pathname === "/api/pools") {
      if (poolsCache.data && Date.now() - poolsCache.at < 60_000) {
        return json(res, 200, poolsCache.data);
      }
      try {
        const d = await cgGet("/api/v3/onchain/networks/solana/trending_pools?page=1");
        poolsCache = { at: Date.now(), data: { pools: d.data.map(poolView), attribution: "Data by CoinGecko API" } };
        return json(res, 200, poolsCache.data);
      } catch (e) {
        if (poolsCache.data) return json(res, 200, poolsCache.data); // stale beats blank
        throw e;
      }
    }
    if (url.pathname.startsWith("/api/pool/")) {
      const addr = url.pathname.split("/")[3];
      const d = await cgGet(`/api/v3/onchain/networks/solana/pools/${addr}`);
      return json(res, 200, { pool: poolView(d.data), attribution: "Data by CoinGecko API" });
    }
    if (url.pathname === "/api/vault") {
      const programId = await loadProgramId();
      const [vaultPda] = await pda(programId, SEEDS.vault);
      const bal = (await rpc.getBalance(vaultPda).send()).value;
      return json(res, 200, {
        programId, vault: vaultPda, vaultBalanceSol: Number(bal) / 1e9,
        cluster: RPC_URL.includes("devnet") ? "devnet" : "custom",
      });
    }
    if (url.pathname === "/api/policies" && req.method === "GET") {
      const policies = existsSync(REGISTRY) ? JSON.parse(readFileSync(REGISTRY, "utf8")) : [];
      return json(res, 200, { policies });
    }
    if (url.pathname === "/api/policies" && req.method === "POST") {
      let body = "";
      for await (const chunk of req) body += chunk;
      const entry = JSON.parse(body);
      const policies = existsSync(REGISTRY) ? JSON.parse(readFileSync(REGISTRY, "utf8")) : [];
      policies.push({ ...entry, status: "active", registeredAt: new Date().toISOString() });
      writeFileSync(REGISTRY, JSON.stringify(policies, null, 2));
      return json(res, 201, { ok: true });
    }
    json(res, 404, { error: "not found" });
  } catch (e) {
    json(res, 500, { error: String(e.message || e) });
  }
});

async function warmPools() {
  try {
    const d = await cgGet("/api/v3/onchain/networks/solana/trending_pools?page=1");
    poolsCache = { at: Date.now(), data: { pools: d.data.map(poolView), attribution: "Data by CoinGecko API" } };
    console.log("pools cache warmed");
  } catch (e) {
    console.log("pools warm failed, retrying in 30s:", e.message);
    setTimeout(warmPools, 30_000);
  }
}

server.listen(PORT, async () => {
  console.log(`SOLamat web on :${PORT} (rpc ${RPC_URL})`);
  warmPools();
  if (process.env.RUN_AGENT === "1") {
    const { startAgent } = await import("../agent/monitor.mjs");
    startAgent();
    console.log("monitoring agent running in-process");
  }
});
