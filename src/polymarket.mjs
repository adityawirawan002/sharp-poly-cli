/**
 * Polymarket public API clients (Data API v2, Gamma API, CLOB V2 Orderbook),
 * whale & multi-wallet convergence engine, UMA OracleWatch radar,
 * orderbook depth / VWAP / EV / Kelly calculator, and non-custodial CLOB V2 router.
 */
import { randomInt } from "node:crypto";
import dns from "node:dns";
import net from "node:net";
import {
  privateKeyToAddress,
  signClobAuth,
  signClobV2Order,
  signPolymarketL2Hmac
} from "./crypto.mjs";

try {
  dns.setDefaultResultOrder("ipv4first");
  if (typeof net.setDefaultAutoSelectFamily === "function") {
    net.setDefaultAutoSelectFamily(false);
  }
} catch {
  /* ignore on runtimes without dns ordering */
}

export const DATA_API_TRADES = "https://data-api.polymarket.com/v2/trades";
export const DATA_API_LEADERBOARD = "https://data-api.polymarket.com/v2/leaderboard";
export const DATA_API_POSITIONS = "https://data-api.polymarket.com/v2/positions";
export const GAMMA_API_MARKETS = "https://gamma-api.polymarket.com/markets";
export const CLOB_API = "https://clob.polymarket.com";
export const SHARP_API_BASE = "https://sharp.monis.dpdns.org";
export const SHARP_PERPS_API = `${SHARP_API_BASE}/api/perps`;
export const FUNDING_RADAR_PERPS_API = "https://funding.monis.dpdns.org/api/polymarket-perps";
export const POLY_PERPS_API = "https://api.perpetuals.polymarket.com";
export const ZERO_BYTES32 =
  "0x0000000000000000000000000000000000000000000000000000000000000000";
export const BYTES32_RE = /^0x[0-9a-fA-F]{64}$/;
export const EVM_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
export const USER_AGENT = "sharp-poly-cli/1.4.1 (+https://sharp.monis.dpdns.org)";

export const POLY_EXCHANGES = Object.freeze({
  v2: Object.freeze({
    name: "Polymarket CTF Exchange",
    version: "3",
    chainId: 137,
    verifyingContract: "0xe3333700cA9d93003F00f0F71f8515005F6c00Aa"
  }),
  ctf: Object.freeze({
    name: "Polymarket CTF Exchange",
    version: "2",
    chainId: 137,
    verifyingContract: "0xE111180000d2663C0091e4f400237545B87B996B"
  }),
  ctfNegRisk: Object.freeze({
    name: "Polymarket CTF Exchange",
    version: "2",
    chainId: 137,
    verifyingContract: "0xe2222d279d744050d28e00520010520000310F59"
  })
});

export function toNum(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

export function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

export function round4(n) {
  return Math.round((Number(n) || 0) * 10000) / 10000;
}

export function parseList(value) {
  if (Array.isArray(value)) return value;
  if (typeof value !== "string" || !value.trim()) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export async function fetchJson(url, { method = "GET", headers = {}, body = null, timeoutMs = 15000, fetchImpl = globalThis.fetch } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      method,
      headers: {
        "user-agent": USER_AGENT,
        accept: "application/json",
        ...headers
      },
      body,
      signal: ctrl.signal
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    if (!res.ok) {
      const detail = json?.error || json?.errorMsg || json?.message || text.slice(0, 200);
      const err = new Error(`HTTP ${res.status} from ${url}: ${detail}`);
      err.status = res.status;
      err.body = json ?? text;
      throw err;
    }
    return json;
  } finally {
    clearTimeout(timer);
  }
}

/* ------------------------------------------------------------------ */
/* Live Whale & Convergence Cluster Engine                            */
/* ------------------------------------------------------------------ */

export function normalizeTrade(raw = {}) {
  const size = toNum(raw.size);
  const price = toNum(raw.price);
  let ts = toNum(raw.timestamp);
  if (ts > 1e12) ts = Math.floor(ts / 1000);
  return {
    wallet: String(raw.proxy_wallet || raw.proxyWallet || "").toLowerCase(),
    side: String(raw.side || "").toUpperCase() === "SELL" ? "SELL" : "BUY",
    tokenId: String(raw.token_id || raw.asset || "").trim(),
    conditionId: String(raw.condition_id || raw.conditionId || "").toLowerCase(),
    size,
    price,
    notionalUsd: round2(size * price),
    ts,
    title: String(raw.title || ""),
    slug: String(raw.slug || ""),
    outcome: String(raw.outcome || "").trim(),
    tx: String(raw.transaction_hash || raw.transactionHash || "")
  };
}

export async function fetchRecentTrades({ pages = 2, limit = 500, fetchImpl = globalThis.fetch } = {}) {
  const trades = [];
  let cursor = "";
  for (let i = 0; i < pages; i += 1) {
    const url = new URL(DATA_API_TRADES);
    url.searchParams.set("limit", String(limit));
    if (cursor) url.searchParams.set("cursor", cursor);
    const body = await fetchJson(url.toString(), { fetchImpl });
    const rows = Array.isArray(body?.data) ? body.data : Array.isArray(body) ? body : [];
    for (const row of rows) {
      const t = normalizeTrade(row);
      if (t.conditionId && t.notionalUsd > 0) trades.push(t);
    }
    cursor = body?.pagination?.next_cursor || "";
    if (!cursor || !rows.length) break;
  }
  return trades;
}

export function detectWhales(trades, { minUsd = 2500, limit = 20 } = {}) {
  return trades
    .filter((t) => t.notionalUsd >= minUsd)
    .sort((a, b) => b.notionalUsd - a.notionalUsd || b.ts - a.ts)
    .slice(0, limit);
}

export function detectClusters(trades, { minWallets = 3, windowSeconds = 3600, minTotalUsd = 1000, limit = 15 } = {}) {
  const groups = new Map();
  for (const t of trades) {
    if (!t.wallet || !t.conditionId) continue;
    const key = `${t.conditionId}:${t.outcome}:${t.side}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(t);
  }

  const clusters = [];
  for (const list of groups.values()) {
    list.sort((a, b) => a.ts - b.ts);
    let best = null;
    for (let i = 0; i < list.length; i += 1) {
      const startTs = list[i].ts;
      const wallets = new Set();
      let totalUsd = 0;
      let weighted = 0;
      let lastTs = startTs;
      let tradeCount = 0;
      for (let j = i; j < list.length; j += 1) {
        if (list[j].ts - startTs > windowSeconds) break;
        wallets.add(list[j].wallet);
        totalUsd += list[j].notionalUsd;
        weighted += list[j].price * list[j].notionalUsd;
        lastTs = list[j].ts;
        tradeCount += 1;
      }
      if (wallets.size >= minWallets && totalUsd >= minTotalUsd) {
        if (!best || wallets.size > best.walletCount || (wallets.size === best.walletCount && totalUsd > best.totalUsd)) {
          best = {
            conditionId: list[i].conditionId,
            tokenId: list[i].tokenId,
            title: list[i].title,
            slug: list[i].slug,
            outcome: list[i].outcome,
            side: list[i].side,
            walletCount: wallets.size,
            tradeCount,
            totalUsd: round2(totalUsd),
            avgPrice: totalUsd > 0 ? round4(weighted / totalUsd) : 0,
            windowSeconds: Math.max(1, lastTs - startTs),
            lastTs
          };
        }
      }
    }
    if (best) clusters.push(best);
  }
  clusters.sort((a, b) => b.walletCount - a.walletCount || b.totalUsd - a.totalUsd);
  return clusters.slice(0, limit);
}

/* ------------------------------------------------------------------ */
/* UMA OracleWatch Dispute Radar                                      */
/* ------------------------------------------------------------------ */

export function normalizeUmaMarket(raw = {}, statusHint = "") {
  const status = String(raw.umaResolutionStatus || statusHint || "").toLowerCase();
  if (status !== "disputed" && status !== "proposed") return null;
  const statuses = parseList(raw.umaResolutionStatuses).map((s) => String(s || "").toLowerCase()).filter(Boolean);
  const disputeRounds = statuses.filter((s) => s === "disputed").length || (status === "disputed" ? 1 : 0);
  const proposalCount = statuses.filter((s) => s === "proposed").length || (status === "proposed" ? 1 : 0);
  const outcomes = parseList(raw.outcomes).map((o) => String(o || ""));
  const prices = parseList(raw.outcomePrices).map((p) => Math.min(1, Math.max(0, toNum(p))));
  const yesPrice = prices[0] ?? 0;
  const noPrice = prices[1] ?? Math.max(0, 1 - yesPrice);
  const dominantPrice = Math.max(yesPrice, noPrice);
  const minPrice = Math.min(yesPrice, noPrice);
  const challengeSpreadPct = status === "proposed" ? round2((1 - dominantPrice) * 100) : round2(minPrice * 100);
  const volumeUsd = round2(toNum(raw.volumeNum ?? raw.volume24hr));
  const liquidityUsd = round2(toNum(raw.liquidityNum ?? raw.liquidity));
  const score = Math.round(
    Math.min(
      100,
      (status === "disputed" ? 35 : 18) +
        Math.min(disputeRounds, 4) * 7 +
        Math.max(0, Math.min(17, Math.log10(Math.max(volumeUsd, 1) / 1000) * 4.25)) +
        Math.max(0, Math.min(8, Math.log10(Math.max(liquidityUsd, 1) / 1000) * 2)) +
        Math.min(12, challengeSpreadPct * 1.2)
    )
  );
  const positionIds = parseList(raw.positionIds).map((v) => String(v || "").trim()).filter(Boolean);
  const clobTokenIds = parseList(raw.clobTokenIds).map((v) => String(v || "").trim()).filter(Boolean);
  return {
    id: String(raw.id || raw.slug || ""),
    slug: String(raw.slug || ""),
    conditionId: String(raw.conditionId || "").toLowerCase(),
    question: String(raw.question || "Untitled UMA market"),
    status,
    disputeRounds,
    proposalCount,
    yesPrice: round4(yesPrice),
    noPrice: round4(noPrice),
    challengeSpreadPct,
    disputeScore: score,
    volumeUsd,
    liquidityUsd,
    umaBond: raw.umaBond != null ? round2(toNum(raw.umaBond)) : null,
    outcomes,
    tokenIds: positionIds.length ? positionIds : clobTokenIds,
    url: raw.slug ? `https://polymarket.com/event/${encodeURIComponent(raw.slug)}` : "https://polymarket.com/"
  };
}

export async function fetchUmaDisputes({ status = "all", limit = 15, fetchImpl = globalThis.fetch } = {}) {
  const urls = [];
  if (status === "all" || status === "disputed") {
    urls.push([
      `${GAMMA_API_MARKETS}?limit=50&closed=false&uma_resolution_status=disputed&order=volume24hr&ascending=false`,
      "disputed"
    ]);
  }
  if (status === "all" || status === "proposed") {
    urls.push([
      `${GAMMA_API_MARKETS}?limit=50&closed=false&uma_resolution_status=proposed&order=volume24hr&ascending=false`,
      "proposed"
    ]);
  }
  const settled = await Promise.allSettled(urls.map(([u]) => fetchJson(u, { fetchImpl })));
  const seen = new Map();
  for (let i = 0; i < settled.length; i += 1) {
    if (settled[i].status !== "fulfilled" || !Array.isArray(settled[i].value)) continue;
    for (const row of settled[i].value) {
      const norm = normalizeUmaMarket(row, urls[i][1]);
      if (norm && !seen.has(norm.id)) seen.set(norm.id, norm);
    }
  }
  return Array.from(seen.values())
    .sort((a, b) => b.disputeScore - a.disputeScore || b.volumeUsd - a.volumeUsd)
    .slice(0, limit);
}

/* ------------------------------------------------------------------ */
/* Orderbook Depth, VWAP Slippage & EV / Kelly Calculator             */
/* ------------------------------------------------------------------ */

export function resolveExchangeDomain(book) {
  if (book && String(book.version || "").toLowerCase() === "v2") {
    return { marketVersion: "v2", domain: POLY_EXCHANGES.v2 };
  }
  return {
    marketVersion: "ctf",
    domain: book?.neg_risk ? POLY_EXCHANGES.ctfNegRisk : POLY_EXCHANGES.ctf
  };
}

export async function resolveAssetId({ tokenId = "", slug = "", outcome = "Yes", fetchImpl = globalThis.fetch } = {}) {
  if (tokenId && /^\d{1,90}$/.test(String(tokenId).trim())) {
    return { assetId: String(tokenId).trim(), market: null };
  }
  if (!slug) throw new Error("Provide either a numeric tokenId/positionId or a market --slug.");
  const url = `${GAMMA_API_MARKETS}?slug=${encodeURIComponent(slug)}&limit=1`;
  const rows = await fetchJson(url, { fetchImpl });
  if (!Array.isArray(rows) || !rows.length) {
    throw new Error(`No Polymarket market found for slug "${slug}".`);
  }
  const m = rows[0];
  const outcomes = parseList(m.outcomes).map((o) => String(o || ""));
  const posIds = parseList(m.positionIds).map((v) => String(v || "").trim()).filter(Boolean);
  const clobIds = parseList(m.clobTokenIds).map((v) => String(v || "").trim()).filter(Boolean);
  const ids = posIds.length ? posIds : clobIds;
  let idx = outcomes.findIndex((o) => o.toLowerCase() === String(outcome).toLowerCase());
  if (idx < 0) idx = 0;
  const assetId = ids[idx] || ids[0];
  if (!assetId) throw new Error(`Could not resolve tokenId/positionId for slug "${slug}".`);
  return {
    assetId,
    market: {
      question: String(m.question || ""),
      slug: String(m.slug || slug),
      outcomes,
      tokenIds: ids
    }
  };
}

export function analyzeOrderbook(book, { side = "BUY", usd = 100, trueProb = null, builderFeeBps = 15 } = {}) {
  const bids = (Array.isArray(book?.bids) ? book.bids : [])
    .map((b) => ({ price: toNum(b.price), size: toNum(b.size) }))
    .filter((b) => b.price > 0 && b.size > 0)
    .sort((a, b) => b.price - a.price);
  const asks = (Array.isArray(book?.asks) ? book.asks : [])
    .map((a) => ({ price: toNum(a.price), size: toNum(a.size) }))
    .filter((a) => a.price > 0 && a.size > 0)
    .sort((a, b) => a.price - b.price);

  const bestBid = bids[0]?.price ?? null;
  const bestAsk = asks[0]?.price ?? null;
  const midpoint = bestBid !== null && bestAsk !== null ? round4((bestBid + bestAsk) / 2) : bestAsk ?? bestBid;
  const spread = bestBid !== null && bestAsk !== null ? round4(Math.max(0, bestAsk - bestBid)) : null;
  const bidDepthUsd = round2(bids.slice(0, 15).reduce((acc, b) => acc + b.price * b.size, 0));
  const askDepthUsd = round2(asks.slice(0, 15).reduce((acc, a) => acc + a.price * a.size, 0));

  const levels = side === "SELL" ? bids : asks;
  let remUsd = Math.max(0, toNum(usd));
  let totalShares = 0;
  let totalUsd = 0;
  let worstPrice = null;
  for (const lvl of levels) {
    if (remUsd <= 0) break;
    const lvlUsd = lvl.price * lvl.size;
    const takeUsd = Math.min(remUsd, lvlUsd);
    const takeShares = takeUsd / lvl.price;
    totalUsd += takeUsd;
    totalShares += takeShares;
    remUsd -= takeUsd;
    worstPrice = lvl.price;
  }
  const vwap = totalShares > 0 ? round4(totalUsd / totalShares) : null;
  const refPrice = side === "SELL" ? bestBid : bestAsk;
  const slippageBps =
    vwap !== null && refPrice
      ? round2((Math.abs(vwap - refPrice) / refPrice) * 10000)
      : null;
  const builderFeeUsd = round4(totalUsd * (builderFeeBps / 10000));

  let ev = null;
  if (trueProb !== null && trueProb > 0 && trueProb < 1 && vwap && vwap > 0 && vwap < 1) {
    const effectivePrice = Math.min(0.9999, vwap * (1 + builderFeeBps / 10000));
    const edge = side === "BUY" ? trueProb - effectivePrice : effectivePrice - trueProb;
    const evPerDollar = side === "BUY" ? trueProb / effectivePrice - 1 : (1 - trueProb) / (1 - effectivePrice) - 1;
    const fullKelly =
      side === "BUY"
        ? Math.max(0, (trueProb - effectivePrice) / (1 - effectivePrice))
        : Math.max(0, (effectivePrice - trueProb) / effectivePrice);
    ev = {
      trueProb: round4(trueProb),
      effectivePrice: round4(effectivePrice),
      edgePct: round2(edge * 100),
      expectedRoiPct: round2(evPerDollar * 100),
      fullKellyPct: round2(fullKelly * 100),
      quarterKellyPct: round2(fullKelly * 25)
    };
  }

  const { marketVersion, domain } = resolveExchangeDomain(book);
  return {
    assetId: String(book?.asset_id || ""),
    marketVersion,
    negRisk: Boolean(book?.neg_risk),
    tickSize: String(book?.tick_size || "0.01"),
    minOrderSize: String(book?.min_order_size || "5"),
    domain,
    bestBid,
    bestAsk,
    midpoint,
    spread,
    bidDepthUsd,
    askDepthUsd,
    simulation: {
      side,
      requestedUsd: round2(usd),
      filledUsd: round2(totalUsd),
      filledShares: round4(totalShares),
      vwap,
      worstPrice,
      slippageBps,
      unfilledUsd: round2(remUsd),
      estBuilderFeeUsd: builderFeeUsd,
      builderFeeBps
    },
    ev,
    topBids: bids.slice(0, 5),
    topAsks: asks.slice(0, 5)
  };
}

/* ------------------------------------------------------------------ */
/* CLOB V2 Precision & Non-Custodial Order Builder / Submitter        */
/* ------------------------------------------------------------------ */

export function tickPrecision(tickSize) {
  const table = {
    "0.1": { price: 1, size: 2, amount: 3 },
    "0.01": { price: 2, size: 2, amount: 4 },
    "0.005": { price: 3, size: 2, amount: 5 },
    "0.0025": { price: 4, size: 2, amount: 6 },
    "0.001": { price: 3, size: 2, amount: 5 },
    "0.0001": { price: 4, size: 2, amount: 6 }
  };
  return table[String(tickSize || "0.01")] || { price: 2, size: 2, amount: 4 };
}

function floorDecimals(val, decimals) {
  const f = 10 ** decimals;
  return Math.floor((Number(val) + 1e-12) * f) / f;
}

export function computeClobV2Amounts({ side, price, usd = null, shares = null, tickSize = "0.01" }) {
  const prec = tickPrecision(tickSize);
  const cleanPrice = floorDecimals(price, prec.price);
  if (!(cleanPrice > 0 && cleanPrice < 1)) {
    throw new Error(`Price must be strictly between 0 and 1 (got ${price}).`);
  }
  let cleanShares;
  if (shares !== null && shares !== undefined) {
    cleanShares = floorDecimals(shares, prec.size);
  } else if (usd !== null && usd !== undefined) {
    cleanShares = floorDecimals(Number(usd) / cleanPrice, prec.size);
  } else {
    throw new Error("Provide either --usd or --shares.");
  }
  if (!(cleanShares > 0)) throw new Error("Order share quantity must be > 0.");
  const cleanUsd = floorDecimals(cleanShares * cleanPrice, prec.amount);
  const usdAtomic = String(Math.round(cleanUsd * 1e6));
  const sharesAtomic = String(Math.round(cleanShares * 1e6));
  const upperSide = String(side || "BUY").toUpperCase() === "SELL" ? "SELL" : "BUY";
  return {
    side: upperSide,
    price: cleanPrice,
    shares: cleanShares,
    notionalUsd: round4(cleanUsd),
    makerAmount: upperSide === "BUY" ? usdAtomic : sharesAtomic,
    takerAmount: upperSide === "BUY" ? sharesAtomic : usdAtomic
  };
}

export async function fetchSharpBuilderConfig({ baseUrl = SHARP_API_BASE, fetchImpl = globalThis.fetch } = {}) {
  try {
    return await fetchJson(`${baseUrl}/api/builder/config`, { fetchImpl, timeoutMs: 8000 });
  } catch {
    return {
      ok: false,
      protocol: "clob-v2",
      chainId: 137,
      builderCode: ZERO_BYTES32,
      builderCodeActive: false,
      takerFeeBps: 15,
      makerFeeBps: 5,
      remoteRelayerSignerEnabled: false,
      perpsBuilderAddress: "0x9FEBfE0faE405d8A150E4734bf65B02565B28D3C",
      contracts: POLY_EXCHANGES
    };
  }
}

export async function prepareClobV2Order({
  tokenId = "",
  slug = "",
  outcome = "Yes",
  side = "BUY",
  price,
  usd = null,
  shares = null,
  orderType = "GTC",
  signatureType = 0,
  maker = "",
  signer = "",
  builderCode = "",
  fetchImpl = globalThis.fetch
}) {
  const resolved = await resolveAssetId({ tokenId, slug, outcome, fetchImpl });
  const book = await fetchJson(`${CLOB_API}/book?token_id=${encodeURIComponent(resolved.assetId)}`, { fetchImpl });
  const { marketVersion, domain } = resolveExchangeDomain(book);
  const amounts = computeClobV2Amounts({
    side,
    price,
    usd,
    shares,
    tickSize: book.tick_size || "0.01"
  });
  const minOrderSize = toNum(book.min_order_size || 5);
  if (amounts.shares < minOrderSize) {
    throw new Error(
      `Order size ${amounts.shares} shares is below Polymarket minimum (${minOrderSize} shares) for this market.`
    );
  }
  const sharpCfg = await fetchSharpBuilderConfig({ fetchImpl });
  const chosenCode = BYTES32_RE.test(builderCode)
    ? builderCode.toLowerCase()
    : BYTES32_RE.test(sharpCfg.builderCode)
      ? sharpCfg.builderCode.toLowerCase()
      : ZERO_BYTES32;

  const salt = randomInt(1, 281474976710655);
  const timestampMs = String(Date.now());
  const order = {
    salt,
    maker: maker || signer || "0x0000000000000000000000000000000000000000",
    signer: signer || "0x0000000000000000000000000000000000000000",
    tokenId: resolved.assetId,
    makerAmount: amounts.makerAmount,
    takerAmount: amounts.takerAmount,
    side: amounts.side,
    signatureType: Number(signatureType || 0),
    timestamp: timestampMs,
    metadata: ZERO_BYTES32,
    builder: chosenCode,
    expiration: "0"
  };
  const feeBps = orderType === "FAK" ? sharpCfg.takerFeeBps ?? 15 : sharpCfg.makerFeeBps ?? 5;
  return {
    assetId: resolved.assetId,
    market: resolved.market,
    marketVersion,
    tickSize: String(book.tick_size || "0.01"),
    minOrderSize,
    domain,
    orderType: String(orderType || "GTC").toUpperCase(),
    amounts,
    order,
    builder: {
      builderCode: chosenCode,
      builderCodeActive: chosenCode !== ZERO_BYTES32,
      feeBps,
      estBuilderFeeUsd: round4(amounts.notionalUsd * (feeBps / 10000))
    }
  };
}

export async function executeClobV2Order(prepared, privateKeyHex, { fetchImpl = globalThis.fetch } = {}) {
  const signerAddr = privateKeyToAddress(privateKeyHex);
  const makerAddr =
    prepared.order.signatureType === 0 || prepared.order.maker === "0x0000000000000000000000000000000000000000"
      ? signerAddr
      : prepared.order.maker;

  const ts = Math.floor(Date.now() / 1000);
  const l1 = signClobAuth(privateKeyHex, { timestamp: ts, nonce: 0, chainId: 137 });
  const l1Headers = {
    POLY_ADDRESS: l1.address,
    POLY_SIGNATURE: l1.signature,
    POLY_TIMESTAMP: l1.timestamp,
    POLY_NONCE: l1.nonce
  };
  let creds;
  try {
    creds = await fetchJson(`${CLOB_API}/auth/derive-api-key`, { method: "GET", headers: l1Headers, fetchImpl });
  } catch {
    creds = await fetchJson(`${CLOB_API}/auth/api-key`, { method: "POST", headers: l1Headers, fetchImpl });
  }

  const order = { ...prepared.order, maker: makerAddr, signer: signerAddr };
  const signature = signClobV2Order(privateKeyHex, prepared.domain, order);
  const bodyObj = {
    deferExec: false,
    order: { ...order, signature },
    orderType: prepared.orderType,
    owner: creds.apiKey
  };
  const wireBody = JSON.stringify(bodyObj);
  const l2Ts = String(Math.floor(Date.now() / 1000));
  const l2Sig = signPolymarketL2Hmac(creds.secret, l2Ts, "POST", "/order", wireBody);

  const result = await fetchJson(`${CLOB_API}/order`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      POLY_ADDRESS: signerAddr,
      POLY_API_KEY: creds.apiKey,
      POLY_PASSPHRASE: creds.passphrase,
      POLY_SIGNATURE: l2Sig,
      POLY_TIMESTAMP: l2Ts
    },
    body: wireBody,
    fetchImpl
  });
  return { signer: signerAddr, maker: makerAddr, orderType: prepared.orderType, result };
}

function shortAddr(addr) {
  const s = String(addr || "").trim();
  return s.length > 12 ? `${s.slice(0, 6)}…${s.slice(-4)}` : s;
}

export async function fetchTopWhales({
  period = "week",
  limit = 15,
  sortBy = "PNL",
  fetchImpl = globalThis.fetch
} = {}) {
  const p = String(period || "week").trim().toLowerCase();
  const timePeriod = ["day", "week", "month", "all"].includes(p) ? p : "week";
  const s = String(sortBy || "PNL").trim().toUpperCase();
  const sort = ["PNL", "VOLUME"].includes(s) ? s : "PNL";
  const cap = Math.min(25, Math.max(1, Math.trunc(Number(limit) || 15)));
  const url = `${DATA_API_LEADERBOARD}?time_period=${encodeURIComponent(timePeriod)}&sort_by=${encodeURIComponent(sort)}&limit=${cap}`;
  const raw = await fetchJson(url, { fetchImpl });
  const rows = Array.isArray(raw) ? raw : Array.isArray(raw?.data) ? raw.data : [];
  const whales = rows
    .map((row, idx) => {
      const address = String(row.user_id || row.proxyWallet || row.address || "").trim().toLowerCase();
      const rawName = String(row.user_name || row.userName || row.name || "").trim();
      const name =
        rawName && !rawName.toLowerCase().startsWith(address.slice(0, 14))
          ? rawName
          : shortAddr(address) || `Whale #${idx + 1}`;
      return {
        rank: Number(row.rank || idx + 1),
        address,
        shortAddress: shortAddr(address),
        name,
        pnlUsd: round2(toNum(row.pnl ?? row.cashPnl ?? 0)),
        volumeUsd: round2(toNum(row.volume ?? row.vol ?? 0)),
        xUsername: String(row.x_username || "").trim(),
        verified: Boolean(row.verified),
        mirrorUrl: address ? `${SHARP_API_BASE}/?tab=copy&wallet=${encodeURIComponent(address)}` : `${SHARP_API_BASE}/?tab=copy`
      };
    })
    .filter((w) => EVM_ADDRESS_RE.test(w.address))
    .slice(0, cap);
  return { timePeriod, sortBy: sort, count: whales.length, whales };
}

export async function fetchWalletPositions(
  rawAddress,
  { limit = 20, sortBy = "CURRENT_VALUE", includeRedeemable = false, fetchImpl = globalThis.fetch } = {}
) {
  const address = String(rawAddress || "").trim();
  if (!EVM_ADDRESS_RE.test(address)) {
    throw new Error("Invalid Polygon/Polymarket wallet address: expected 0x followed by 40 hex characters.");
  }
  const norm = address.toLowerCase();
  const cap = Math.min(50, Math.max(1, Math.trunc(Number(limit) || 20)));
  const sortKey = String(sortBy || "CURRENT_VALUE").trim().toUpperCase();
  const apiSort =
    sortKey === "CASHPNL" || sortKey === "UNREALIZED_PNL"
      ? "UNREALIZED_PNL"
      : sortKey === "SIZE" || sortKey === "TOKENS"
        ? "TOKENS"
        : "CURRENT_VALUE";
  const fetchLimit = Math.min(50, Math.max(cap * 2, 25));
  const url = `${DATA_API_POSITIONS}?user=${encodeURIComponent(norm)}&status=OPEN&sort_by=${encodeURIComponent(apiSort)}&sort_direction=DESC&limit=${fetchLimit}`;
  const raw = await fetchJson(url, { fetchImpl });
  const rows = Array.isArray(raw) ? raw : Array.isArray(raw?.data) ? raw.data : [];
  const firstNamed = rows.find((r) => r && (r.name || r.user_name));
  const name = String(firstNamed?.name || firstNamed?.user_name || "").trim() || shortAddr(norm);

  const allNormalized = rows
    .map((r) => {
      const tokenId = String(r.token_id || r.asset || r.tokenId || "").trim();
      const slug = String(r.slug || "").trim();
      const eventSlug = String(r.event_slug || r.eventSlug || slug).trim();
      const outcome = String(r.outcome || "Yes").trim();
      const size = round4(toNum(r.current_size ?? r.size ?? r.total_size ?? 0));
      const avgPrice = round4(toNum(r.avg_price ?? r.avgPrice ?? 0));
      const curPrice = round4(toNum(r.current_price ?? r.curPrice ?? 0));
      const currentValueUsd = round2(
        r.current_value !== undefined && r.current_value !== null ? toNum(r.current_value) : size * curPrice
      );
      const entryCostUsd = round2(
        r.entry_cost_usdc !== undefined && r.entry_cost_usdc !== null ? toNum(r.entry_cost_usdc) : size * avgPrice
      );
      const cashPnl = round2(toNum(r.unrealized_pnl ?? r.cashPnl ?? r.total_pnl ?? currentValueUsd - entryCostUsd));
      const percentPnl = round2(
        r.percent_pnl !== undefined && r.percent_pnl !== null
          ? toNum(r.percent_pnl)
          : entryCostUsd > 0
            ? (cashPnl / entryCostUsd) * 100
            : 0
      );
      const status = String(r.status || (r.redeemable ? "REDEEMABLE" : "OPEN")).toUpperCase();
      const redeemable = Boolean(r.redeemable || status === "REDEEMABLE" || status === "REDEEMABLE_LOST");
      return {
        title: String(r.title || r.question || "Polymarket Market").trim(),
        slug: slug || eventSlug,
        eventSlug,
        conditionId: String(r.condition_id || r.conditionId || "").trim(),
        tokenId,
        asset: tokenId,
        outcome,
        size,
        avgPrice,
        curPrice,
        currentValueUsd,
        entryCostUsd,
        cashPnl,
        percentPnl,
        status,
        redeemable,
        endDate: r.end_date || r.endDate || null,
        quickTrade: {
          tokenId,
          slug: slug || eventSlug,
          outcome,
          side: "BUY",
          suggestedPrice: curPrice > 0.001 && curPrice < 0.999 ? curPrice : avgPrice > 0.001 && avgPrice < 0.999 ? avgPrice : 0.5
        }
      };
    })
    .filter((p) => p.size > 0);

  const openOnly = allNormalized.filter((p) => p.status === "OPEN" && !p.redeemable);
  const chosen = includeRedeemable ? allNormalized : openOnly;
  if (sortKey === "CASHPNL" || sortKey === "UNREALIZED_PNL") {
    chosen.sort((a, b) => b.cashPnl - a.cashPnl);
  } else if (sortKey === "PERCENTPNL") {
    chosen.sort((a, b) => b.percentPnl - a.percentPnl);
  } else if (sortKey === "SIZE" || sortKey === "TOKENS") {
    chosen.sort((a, b) => b.size - a.size);
  } else {
    chosen.sort((a, b) => b.currentValueUsd - a.currentValueUsd || b.cashPnl - a.cashPnl);
  }
  const sliced = chosen.slice(0, cap);
  return {
    address: norm,
    shortAddress: shortAddr(norm),
    name,
    sortBy: sortKey,
    count: sliced.length,
    summary: {
      openPositions: openOnly.length,
      totalValueUsd: round2(chosen.reduce((acc, p) => acc + p.currentValueUsd, 0)),
      totalCostUsd: round2(chosen.reduce((acc, p) => acc + p.entryCostUsd, 0)),
      totalUnrealizedPnlUsd: round2(chosen.reduce((acc, p) => acc + p.cashPnl, 0))
    },
    positions: sliced
  };
}

/* ------------------------------------------------------------------ */
/* Polymarket Perps Funding & OI Scanner (FundingRadar + Direct API)  */
/* ------------------------------------------------------------------ */

const VALID_PERPS_CATEGORIES = new Set(["all", "pre_ipo", "crypto", "equity", "commodity", "index"]);
const VALID_PERPS_SORTS = new Set(["apr", "oi"]);

function parseIntervalHours(raw) {
  const s = String(raw || "1h").trim().toLowerCase();
  const m = s.match(/^(\d+(?:\.\d+)?)h$/);
  const h = m ? Number(m[1]) : Number(s);
  return Number.isFinite(h) && h > 0 ? h : 1;
}

function computePerpsStats(allMarkets) {
  const categories = {};
  let totalOiUsd = 0;
  let totalLongCount = 0;
  let totalShortCount = 0;
  let topAbs = null;
  let topPos = null;
  let topNeg = null;
  let topOi = null;

  for (const m of allMarkets) {
    const cat = m.category || "other";
    categories[cat] = (categories[cat] || 0) + 1;
    totalOiUsd += toNum(m.oiUsd);
    totalLongCount += Math.trunc(toNum(m.longCount));
    totalShortCount += Math.trunc(toNum(m.shortCount));
    if (!topAbs || Math.abs(m.fundingAprPct) > Math.abs(topAbs.fundingAprPct)) topAbs = m;
    if (!topPos || m.fundingAprPct > topPos.fundingAprPct) topPos = m;
    if (!topNeg || m.fundingAprPct < topNeg.fundingAprPct) topNeg = m;
    if (!topOi || m.oiUsd > topOi.oiUsd) topOi = m;
  }

  return {
    totalMarkets: allMarkets.length,
    totalOiUsd: round2(totalOiUsd),
    totalLongCount,
    totalShortCount,
    categories,
    topAbsAprSymbol: topAbs?.symbol || null,
    topAbsAprPct: topAbs ? topAbs.fundingAprPct : 0,
    topPositiveAprSymbol: topPos?.symbol || null,
    topPositiveAprPct: topPos ? topPos.fundingAprPct : 0,
    topNegativeAprSymbol: topNeg?.symbol || null,
    topNegativeAprPct: topNeg ? topNeg.fundingAprPct : 0,
    topOiSymbol: topOi?.symbol || null,
    topOiUsd: topOi ? topOi.oiUsd : 0
  };
}

export function buildPerpLinks(market = {}) {
  const sym = String(market.symbol || market.displaySymbol || "").trim().toUpperCase();
  const base = String(market.baseAsset || sym.split("-")[0] || "").trim().toUpperCase();
  return {
    sharpUrl: sym ? `${SHARP_API_BASE}/perps/${encodeURIComponent(sym)}` : `${SHARP_API_BASE}/perps`,
    crossVenueUrl: base
      ? `https://funding.monis.dpdns.org/funding/${encodeURIComponent(base)}`
      : "https://funding.monis.dpdns.org/polymarket-perps-funding"
  };
}

function enrichPerpMarket(market) {
  const links = buildPerpLinks(market);
  return {
    ...market,
    sharpUrl: market.sharpUrl || links.sharpUrl,
    crossVenueUrl: market.crossVenueUrl || links.crossVenueUrl
  };
}

function filterAndSortPerps(markets, { category = "all", sort = "apr", symbol = "", limit = 25 } = {}) {
  const symQuery = String(symbol || "").trim().toLowerCase();
  const byCat = markets.filter(
    (m) => category === "all" || String(m.category || "").toLowerCase() === category
  );
  let filtered = byCat;
  if (symQuery) {
    const exactSymbol = byCat.filter(
      (m) =>
        String(m.symbol || "").trim().toLowerCase() === symQuery ||
        String(m.displaySymbol || "").trim().toLowerCase() === symQuery
    );
    const exactBase = exactSymbol.length
      ? []
      : byCat.filter((m) => String(m.baseAsset || "").trim().toLowerCase() === symQuery);
    if (exactSymbol.length) {
      filtered = exactSymbol;
    } else if (exactBase.length) {
      filtered = exactBase;
    } else {
      filtered = byCat.filter((m) => {
        const hay = `${m.symbol || ""} ${m.displaySymbol || ""} ${m.baseAsset || ""}`.toLowerCase();
        return hay.includes(symQuery);
      });
    }
  }
  filtered.sort((a, b) => {
    if (sort === "oi") return toNum(b.oiUsd) - toNum(a.oiUsd) || Math.abs(toNum(b.fundingAprPct)) - Math.abs(toNum(a.fundingAprPct));
    return Math.abs(toNum(b.fundingAprPct)) - Math.abs(toNum(a.fundingAprPct)) || toNum(b.oiUsd) - toNum(a.oiUsd);
  });
  return filtered.slice(0, limit).map(enrichPerpMarket);
}

export async function fetchPolymarketPerps({
  category = "all",
  sort = "apr",
  symbol = "",
  limit = 25,
  fetchImpl = globalThis.fetch
} = {}) {
  const cat = String(category || "all").trim().toLowerCase();
  const normCat = VALID_PERPS_CATEGORIES.has(cat) ? cat : "all";
  const normSort = VALID_PERPS_SORTS.has(String(sort || "apr").trim().toLowerCase())
    ? String(sort || "apr").trim().toLowerCase()
    : "apr";
  const sym = String(symbol || "").trim();
  const cap = Math.min(100, Math.max(1, Math.trunc(Number(limit) || 25)));

  // Primary: FundingRadar normalized Polymarket Perps endpoint
  try {
    const url = new URL(FUNDING_RADAR_PERPS_API);
    if (normCat !== "all") url.searchParams.set("category", normCat);
    url.searchParams.set("sort", normSort);
    url.searchParams.set("limit", sym ? "100" : String(cap));
    const data = await fetchJson(url.toString(), { fetchImpl, timeoutMs: 12000 });
    if (data && data.ok && Array.isArray(data.markets)) {
      const markets = filterAndSortPerps(data.markets, {
        category: normCat,
        sort: normSort,
        symbol: sym,
        limit: cap
      });
      const primaryMarket = markets.length === 1 ? markets[0] : null;
      return {
        venue: "polymarket_perps",
        venueLabel: data.venueLabel || "Polymarket Perps",
        source: "funding_radar",
        isDex: true,
        fundingInterval: data.fundingInterval || "1h",
        fetchedAt: data.fetchedAt || new Date().toISOString(),
        totalMarkets: Number(data.totalMarkets ?? data.stats?.totalMarkets ?? data.markets.length),
        count: markets.length,
        category: normCat,
        sort: normSort,
        symbol: sym || null,
        stats: data.stats || computePerpsStats(data.markets),
        links: {
          page: `${SHARP_API_BASE}/perps`,
          dashboard: `${SHARP_API_BASE}/?tab=perps`,
          fundingRadar: "https://funding.monis.dpdns.org/polymarket-perps-funding",
          ...(primaryMarket
            ? { sharpMarket: primaryMarket.sharpUrl, crossVenue: primaryMarket.crossVenueUrl }
            : {})
        },
        markets
      };
    }
  } catch {
    /* fall through to Sharp Perps API */
  }

  // Secondary: Sharp /api/perps endpoint
  try {
    const url = new URL(SHARP_PERPS_API);
    if (normCat !== "all") url.searchParams.set("category", normCat);
    url.searchParams.set("sort", normSort);
    if (sym) url.searchParams.set("symbol", sym);
    url.searchParams.set("limit", sym ? "100" : String(cap));
    const data = await fetchJson(url.toString(), { fetchImpl, timeoutMs: 12000 });
    if (data && data.ok && Array.isArray(data.markets)) {
      const markets = filterAndSortPerps(data.markets, {
        category: normCat,
        sort: normSort,
        symbol: sym,
        limit: cap
      });
      const primaryMarket = markets.length === 1 ? markets[0] : null;
      return {
        venue: "polymarket_perps",
        venueLabel: data.venueLabel || "Polymarket Perps",
        source: "sharp_api",
        isDex: true,
        fundingInterval: data.fundingInterval || "1h",
        fetchedAt: data.fetchedAt || new Date().toISOString(),
        totalMarkets: Number(data.totalMarkets ?? data.stats?.totalMarkets ?? data.markets.length),
        count: markets.length,
        category: normCat,
        sort: normSort,
        symbol: sym || null,
        stats: data.stats || computePerpsStats(data.markets),
        links: {
          page: `${SHARP_API_BASE}/perps`,
          dashboard: `${SHARP_API_BASE}/?tab=perps`,
          fundingRadar: "https://funding.monis.dpdns.org/polymarket-perps-funding",
          ...(primaryMarket
            ? { sharpMarket: primaryMarket.sharpUrl, crossVenue: primaryMarket.crossVenueUrl }
            : {})
        },
        markets
      };
    }
  } catch {
    /* fall through to direct Polymarket Perpetuals API */
  }

  // Fallback: direct Polymarket Perpetuals v1 public info endpoints
  const [instrumentsRaw, tickersRaw] = await Promise.all([
    fetchJson(`${POLY_PERPS_API}/v1/info/instruments`, { fetchImpl, timeoutMs: 12000 }),
    fetchJson(`${POLY_PERPS_API}/v1/info/tickers`, { fetchImpl, timeoutMs: 12000 })
  ]);
  const instruments = Array.isArray(instrumentsRaw) ? instrumentsRaw : Array.isArray(instrumentsRaw?.data) ? instrumentsRaw.data : [];
  const tickers = Array.isArray(tickersRaw) ? tickersRaw : Array.isArray(tickersRaw?.data) ? tickersRaw.data : [];

  const tickById = new Map();
  const tickBySym = new Map();
  for (const t of tickers) {
    if (t.instrument_id !== undefined && t.instrument_id !== null) tickById.set(Number(t.instrument_id), t);
    if (t.symbol) tickBySym.set(String(t.symbol).toUpperCase(), t);
  }

  const allMarkets = instruments.map((inst) => {
    const id = Number(inst.instrument_id);
    const symbolStr = String(inst.symbol || "").trim();
    const tick = tickById.get(id) || tickBySym.get(symbolStr.toUpperCase()) || {};
    const markPrice = toNum(tick.mark_price);
    const indexPrice = toNum(tick.index_price);
    const lastPrice = toNum(tick.last_price);
    const openInterestBase = toNum(tick.open_interest);
    const refPrice = markPrice || indexPrice || lastPrice;
    const oiUsd = round2(openInterestBase * refPrice);
    const fundingRate1h = toNum(tick.funding_rate);
    const fundingInterval = String(inst.funding_interval || "1h");
    const intervalHours = parseIntervalHours(fundingInterval);
    const fundingAprPct = round2(fundingRate1h * (24 / intervalHours) * 365 * 100);
    return {
      instrumentId: Number.isFinite(id) ? id : null,
      symbol: symbolStr,
      displaySymbol: String(inst.display_symbol || symbolStr),
      baseAsset: String(inst.base_asset || symbolStr.split("-")[0] || ""),
      category: String(inst.category || "other").toLowerCase(),
      markPrice,
      indexPrice,
      lastPrice,
      openInterestBase,
      oiUsd,
      longCount: Math.trunc(toNum(tick.long_count)),
      shortCount: Math.trunc(toNum(tick.short_count)),
      fundingRate1h,
      fundingAprPct,
      fundingInterval,
      intervalHours,
      maxLeverage: toNum(inst.max_leverage),
      nextFunding: tick.next_funding ?? null,
      timestamp: tick.timestamp ?? Date.now()
    };
  });

  const stats = computePerpsStats(allMarkets);
  const markets = filterAndSortPerps(allMarkets, {
    category: normCat,
    sort: normSort,
    symbol: sym,
    limit: cap
  });
  const primaryMarket = markets.length === 1 ? markets[0] : null;

  return {
    venue: "polymarket_perps",
    venueLabel: "Polymarket Perps",
    source: "polymarket_perps_direct",
    isDex: true,
    fundingInterval: "1h",
    fetchedAt: new Date().toISOString(),
    totalMarkets: allMarkets.length,
    count: markets.length,
    category: normCat,
    sort: normSort,
    symbol: sym || null,
    stats,
    links: {
      page: `${SHARP_API_BASE}/perps`,
      dashboard: `${SHARP_API_BASE}/?tab=perps`,
      fundingRadar: "https://funding.monis.dpdns.org/polymarket-perps-funding",
      ...(primaryMarket
        ? { sharpMarket: primaryMarket.sharpUrl, crossVenue: primaryMarket.crossVenueUrl }
        : {})
    },
    markets
  };
}

/* ------------------------------------------------------------------ */
/* Sharp Signals Feed Clients (Free Preview + Pro Authenticated)      */
/* ------------------------------------------------------------------ */

export async function fetchSharpSignals({ limit = 8, fetchImpl = globalThis.fetch } = {}) {
  const cap = Math.min(8, Math.max(1, Math.trunc(Number(limit) || 8)));
  const data = await fetchJson(`${SHARP_API_BASE}/api/signals?limit=${cap}`, { fetchImpl });
  const signals = Array.isArray(data?.signals) ? data.signals.slice(0, cap) : [];
  return {
    ok: true,
    tier: data?.tier || "free",
    count: signals.length,
    stats: data?.stats || {},
    signals
  };
}

export async function fetchSharpProSignals({
  limit = 25,
  minUsd,
  minScore,
  query,
  kind,
  flag,
  apiKey,
  fetchImpl = globalThis.fetch
} = {}) {
  const url = new URL(`${SHARP_API_BASE}/api/pro/signals`);
  const cap = Math.min(50, Math.max(1, Math.trunc(Number(limit) || 25)));
  url.searchParams.set("limit", String(cap));
  if (minUsd !== undefined && minUsd !== null && minUsd !== "") url.searchParams.set("minUsd", String(minUsd));
  if (minScore !== undefined && minScore !== null && minScore !== "") url.searchParams.set("minScore", String(minScore));
  if (query) url.searchParams.set("query", String(query));
  if (kind) url.searchParams.set("kind", String(kind));
  if (flag) url.searchParams.set("flag", String(flag));
  const headers = apiKey ? { authorization: `Bearer ${String(apiKey).trim()}` } : {};
  return fetchJson(url.toString(), { headers, fetchImpl });
}
