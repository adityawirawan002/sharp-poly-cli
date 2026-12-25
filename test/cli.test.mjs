import test from "node:test";
import assert from "node:assert/strict";
import {
  clobAuthDigest,
  clobV2OrderDigest,
  ecrecoverAddress,
  keccak256,
  privateKeyToAddress,
  signClobAuth,
  signClobV2Order,
  signPolymarketL2Hmac
} from "../src/crypto.mjs";
import {
  POLY_EXCHANGES,
  ZERO_BYTES32,
  analyzeOrderbook,
  computeClobV2Amounts,
  detectClusters,
  detectWhales,
  fetchPolymarketPerps,
  normalizeUmaMarket,
  prepareClobV2Order
} from "../src/polymarket.mjs";
import { parseArgs, runCli } from "../src/cli.mjs";
import { MCP_TOOLS, handleMcpMessage, runStdioMcpServer } from "../src/mcp.mjs";
import { PassThrough } from "node:stream";

test("Keccak-256 matches official Ethereum test vectors", () => {
  assert.equal(
    keccak256("").toString("hex"),
    "c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470"
  );
  assert.equal(
    keccak256("abc").toString("hex"),
    "4e03657aea45a94fc7d47ba826c8d667c0d1e6e33a64a036ec44f58fa12d6c45"
  );
});

test("secp256k1 key derivation, EIP-712 ClobAuth, and CLOB V2 Order signing pass ecrecover", () => {
  // Well-known Hardhat/Foundry test private key #0 (public test vector, never holds real funds)
  const testPk = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
  const expectedAddr = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";
  const addr = privateKeyToAddress(testPk);
  assert.equal(addr, expectedAddr);

  const auth = signClobAuth(testPk, { timestamp: 1798200000, nonce: 0, chainId: 137 });
  const authDigest = clobAuthDigest({ address: addr, timestamp: 1798200000, nonce: 0, chainId: 137 });
  assert.equal(ecrecoverAddress(authDigest, auth.signature), expectedAddr);

  const order = {
    salt: 479249096354,
    maker: addr,
    signer: addr,
    tokenId: "12345678901234567890",
    makerAmount: "5200000",
    takerAmount: "10000000",
    side: "BUY",
    signatureType: 0,
    timestamp: "1798200000000",
    metadata: ZERO_BYTES32,
    builder: "0x" + "11".repeat(32)
  };
  const sig = signClobV2Order(testPk, POLY_EXCHANGES.v2, order);
  const orderDigest = clobV2OrderDigest(POLY_EXCHANGES.v2, order);
  assert.equal(ecrecoverAddress(orderDigest, sig), expectedAddr);

  const l2 = signPolymarketL2Hmac(Buffer.from("secret-key").toString("base64"), "1798200000", "POST", "/order", "{}");
  assert.equal(typeof l2, "string");
  assert.equal(l2.length, 44);
});

test("detectWhales and detectClusters accurately score convergence", () => {
  const now = 1798200000;
  const trades = [
    { wallet: "0x1", side: "BUY", tokenId: "10", conditionId: "0xc1", size: 6000, price: 0.5, notionalUsd: 3000, ts: now, title: "Market A", slug: "m-a", outcome: "Yes" },
    { wallet: "0x2", side: "BUY", tokenId: "10", conditionId: "0xc1", size: 2000, price: 0.52, notionalUsd: 1040, ts: now + 60, title: "Market A", slug: "m-a", outcome: "Yes" },
    { wallet: "0x3", side: "BUY", tokenId: "10", conditionId: "0xc1", size: 3000, price: 0.55, notionalUsd: 1650, ts: now + 120, title: "Market A", slug: "m-a", outcome: "Yes" },
    { wallet: "0x4", side: "SELL", tokenId: "11", conditionId: "0xc2", size: 100, price: 0.2, notionalUsd: 20, ts: now, title: "Small", slug: "s", outcome: "No" }
  ];
  const whales = detectWhales(trades, { minUsd: 2500 });
  assert.equal(whales.length, 1);
  assert.equal(whales[0].wallet, "0x1");

  const clusters = detectClusters(trades, { minWallets: 3, windowSeconds: 600, minTotalUsd: 1000 });
  assert.equal(clusters.length, 1);
  assert.equal(clusters[0].walletCount, 3);
  assert.equal(clusters[0].totalUsd, 5690);
});

test("analyzeOrderbook computes VWAP, slippage, builder fee, and EV/Kelly", () => {
  const book = {
    asset_id: "999",
    version: "v2",
    neg_risk: false,
    tick_size: "0.01",
    min_order_size: "5",
    bids: [{ price: "0.49", size: "500" }],
    asks: [
      { price: "0.50", size: "100" },
      { price: "0.52", size: "500" }
    ]
  };
  const res = analyzeOrderbook(book, { side: "BUY", usd: 102, trueProb: 0.65, builderFeeBps: 15 });
  assert.equal(res.marketVersion, "v2");
  assert.equal(res.domain.version, "3");
  assert.equal(res.bestBid, 0.49);
  assert.equal(res.bestAsk, 0.5);
  assert.equal(res.simulation.filledUsd, 102);
  assert.equal(res.simulation.filledShares, 200);
  assert.ok(res.simulation.vwap > 0.5 && res.simulation.vwap < 0.52);
  assert.ok(res.ev.edgePct > 10);
  assert.ok(res.ev.quarterKellyPct > 0);
});

test("computeClobV2Amounts and prepareClobV2Order follow Polymarket tick precision", async () => {
  const amt = computeClobV2Amounts({ side: "BUY", price: 0.52, shares: 10, tickSize: "0.01" });
  assert.equal(amt.makerAmount, "5200000");
  assert.equal(amt.takerAmount, "10000000");

  const mockFetch = async (url) => {
    if (String(url).includes("/book")) {
      return new Response(
        JSON.stringify({
          asset_id: "777",
          version: "v2",
          tick_size: "0.01",
          min_order_size: "5",
          bids: [{ price: "0.51", size: "100" }],
          asks: [{ price: "0.52", size: "100" }]
        }),
        { status: 200 }
      );
    }
    return new Response(
      JSON.stringify({
        ok: true,
        builderCode: "0x" + "aa".repeat(32),
        builderCodeActive: true,
        takerFeeBps: 15,
        makerFeeBps: 5
      }),
      { status: 200 }
    );
  };
  const prep = await prepareClobV2Order({
    tokenId: "777",
    side: "BUY",
    price: 0.52,
    shares: 10,
    fetchImpl: mockFetch
  });
  assert.equal(prep.domain.version, "3");
  assert.equal(prep.order.builder, "0x" + "aa".repeat(32));
  assert.equal(prep.builder.builderCodeActive, true);
});

test("normalizeUmaMarket parses disputed UMA market deterministically", () => {
  const m = normalizeUmaMarket({
    id: "uma-1",
    slug: "test-dispute",
    question: "Will X happen?",
    umaResolutionStatus: "disputed",
    umaResolutionStatuses: '["proposed","disputed"]',
    outcomes: '["Yes","No"]',
    outcomePrices: '["0.62","0.38"]',
    volumeNum: 250000,
    liquidityNum: 40000,
    umaBond: 750
  });
  assert.equal(m.status, "disputed");
  assert.equal(m.disputeRounds, 1);
  assert.equal(m.challengeSpreadPct, 38);
  assert.ok(m.disputeScore >= 60);
});

test("parseArgs and CLI help output work cleanly", async () => {
  const parsed = parseArgs(["whales", "--min-usd", "5000", "--json"]);
  assert.equal(parsed.command, "whales");
  assert.equal(parsed.flags["min-usd"], "5000");
  assert.equal(parsed.flags.json, true);

  const lines = [];
  const code = await runCli(["--help"], { log: (s) => lines.push(s) });
  assert.equal(code, 0);
  assert.match(lines.join("\n"), /CLOB V2/);
  assert.match(lines.join("\n"), /sharp-poly mcp|mcp\s+Run zero-dependency/);
});

test("MCP stdio server exposes all 11 Polymarket tools and executes them with dynamic builder config", async () => {
  const activeCode = "0xa5fb30003b1d2a747f6bfe19a75976b0ef9641641d351e20ee205c81adad1a88";
  const now = Math.floor(Date.now() / 1000);
  const mockFetch = async (url) => {
    const u = String(url);
    if (u.includes("/api/signals")) {
      return new Response(
        JSON.stringify({
          ok: true,
          tier: "free",
          count: 1,
          stats: { tradesScanned: 500, signals: 1 },
          signals: [{ id: "sig-1", kind: "trade", title: "Test Signal", notionalUsd: 5000 }]
        }),
        { status: 200 }
      );
    }
    if (u.includes("/api/pro/signals")) {
      return new Response(
        JSON.stringify({
          ok: true,
          tier: "pro",
          count: 1,
          signals: [{ id: "pro-1", kind: "cluster", title: "Pro Signal", notionalUsd: 12000 }]
        }),
        { status: 200 }
      );
    }
    if (u.includes("/api/builder/config")) {
      return new Response(
        JSON.stringify({
          ok: true,
          protocol: "clob-v2",
          chainId: 137,
          builderCode: activeCode,
          builderCodeActive: true,
          takerFeeBps: 15,
          makerFeeBps: 5
        }),
        { status: 200 }
      );
    }
    if (u.includes("/v2/trades")) {
      return new Response(
        JSON.stringify({
          data: [
            { proxyWallet: "0x1", side: "BUY", asset: "777", conditionId: "0xc1", size: 8000, price: 0.5, timestamp: now, title: "Test Whale Market", slug: "test-whale", outcome: "Yes" },
            { proxyWallet: "0x2", side: "BUY", asset: "777", conditionId: "0xc1", size: 3000, price: 0.52, timestamp: now + 30, title: "Test Whale Market", slug: "test-whale", outcome: "Yes" },
            { proxyWallet: "0x3", side: "BUY", asset: "777", conditionId: "0xc1", size: 3000, price: 0.54, timestamp: now + 60, title: "Test Whale Market", slug: "test-whale", outcome: "Yes" }
          ],
          pagination: { has_more: false }
        }),
        { status: 200 }
      );
    }
    if (u.includes("uma_resolution_status=")) {
      return new Response(
        JSON.stringify([
          {
            id: "uma-99",
            slug: "uma-99",
            question: "Will UMA resolve Yes?",
            umaResolutionStatus: "disputed",
            umaResolutionStatuses: '["proposed","disputed"]',
            outcomes: '["Yes","No"]',
            outcomePrices: '["0.60","0.40"]',
            volumeNum: 200000,
            liquidityNum: 50000,
            umaBond: 750
          }
        ]),
        { status: 200 }
      );
    }
    if (u.includes("/v2/leaderboard")) {
      return new Response(
        JSON.stringify({
          data: [
            {
              rank: 1,
              user_id: "0xad5353afe30c2da57709e2704ef3ccdcf67eef24",
              user_name: "xtxpleasecallme",
              pnl: 875890.42,
              volume: 4210000.1,
              verified: true
            }
          ]
        }),
        { status: 200 }
      );
    }
    if (u.includes("/v2/positions")) {
      return new Response(
        JSON.stringify({
          data: [
            {
              proxy_wallet: "0xad5353afe30c2da57709e2704ef3ccdcf67eef24",
              token_id: "777",
              condition_id: "0xcond777",
              current_size: 1000,
              avg_price: 0.45,
              entry_cost_usdc: 450,
              current_price: 0.65,
              current_value: 650,
              unrealized_pnl: 200,
              percent_pnl: 44.44,
              status: "OPEN",
              redeemable: false,
              title: "Will BTC hit $150k?",
              slug: "btc-150k",
              outcome: "Yes",
              end_date: "2027-01-01",
              name: "xtxpleasecallme"
            }
          ]
        }),
        { status: 200 }
      );
    }
    if (u.includes("/api/polymarket-perps")) {
      return new Response(
        JSON.stringify({
          ok: true,
          venue: "polymarket_perps",
          venueLabel: "Polymarket Perps",
          isDex: true,
          fundingInterval: "1h",
          fetchedAt: "2026-12-25T20:00:00.000Z",
          totalMarkets: 89,
          count: 2,
          stats: {
            totalMarkets: 89,
            totalOiUsd: 34870000,
            totalLongCount: 6297,
            totalShortCount: 2429,
            categories: { pre_ipo: 9, commodity: 8, crypto: 28, equity: 38, index: 6 }
          },
          markets: [
            {
              instrumentId: 102,
              symbol: "OPENAI-USD",
              displaySymbol: "OPENAI-USD",
              baseAsset: "OPENAI",
              category: "pre_ipo",
              markPrice: 1500.9,
              indexPrice: 1493.44,
              lastPrice: 1502.3,
              openInterestBase: 375.96,
              oiUsd: 564280.09,
              longCount: 115,
              shortCount: 89,
              fundingRate1h: 0.00027597,
              fundingAprPct: 241.75,
              fundingInterval: "1h",
              intervalHours: 1,
              maxLeverage: 10
            },
            {
              instrumentId: 99,
              symbol: "H100-USD",
              displaySymbol: "H100-USD",
              baseAsset: "H100",
              category: "commodity",
              markPrice: 2.665,
              indexPrice: 2.69,
              lastPrice: 2.667,
              openInterestBase: 17052.78,
              oiUsd: 45445.68,
              longCount: 34,
              shortCount: 29,
              fundingRate1h: -0.00046137,
              fundingAprPct: -404.16,
              fundingInterval: "1h",
              intervalHours: 1,
              maxLeverage: 3
            }
          ]
        }),
        { status: 200 }
      );
    }
    if (u.includes("/book")) {
      return new Response(
        JSON.stringify({
          asset_id: "777",
          version: "v2",
          neg_risk: false,
          tick_size: "0.01",
          min_order_size: "5",
          bids: [{ price: "0.49", size: "500" }],
          asks: [
            { price: "0.50", size: "100" },
            { price: "0.52", size: "500" }
          ]
        }),
        { status: 200 }
      );
    }
    return new Response("not found", { status: 404 });
  };

  const init = await handleMcpMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }, { fetchImpl: mockFetch });
  assert.equal(init.result.protocolVersion, "2025-03-26");
  assert.equal(init.result.serverInfo.version, "1.4.0");

  const notif = await handleMcpMessage({ jsonrpc: "2.0", method: "notifications/initialized" }, { fetchImpl: mockFetch });
  assert.equal(notif, null);

  const list = await handleMcpMessage({ jsonrpc: "2.0", id: 2, method: "tools/list" }, { fetchImpl: mockFetch });
  assert.equal(list.result.tools.length, 11);
  assert.deepEqual(
    list.result.tools.map((t) => t.name),
    [
      "get_sharp_signals",
      "get_pro_signals",
      "get_uma_disputes",
      "sharp_scan_whales",
      "sharp_scan_clusters",
      "sharp_scan_uma_disputes",
      "sharp_orderbook_sizing",
      "sharp_build_clob_v2_order",
      "sharp_top_whales",
      "sharp_mirror_wallet",
      "sharp_perps_funding"
    ]
  );
  assert.equal(MCP_TOOLS.length, 11);

  const freeSignals = await handleMcpMessage(
    { jsonrpc: "2.0", id: 21, method: "tools/call", params: { name: "get_sharp_signals", arguments: { limit: 4 } } },
    { fetchImpl: mockFetch }
  );
  assert.equal(freeSignals.result.structuredContent.ok, true);
  assert.equal(freeSignals.result.structuredContent.count, 1);

  const proDenied = await handleMcpMessage(
    { jsonrpc: "2.0", id: 22, method: "tools/call", params: { name: "get_pro_signals", arguments: { limit: 5 } } },
    { fetchImpl: mockFetch }
  );
  assert.equal(proDenied.error.code, -32001);

  const proOk = await handleMcpMessage(
    { jsonrpc: "2.0", id: 23, method: "tools/call", params: { name: "get_pro_signals", arguments: { limit: 5, apiKey: "sharp_test_key" } } },
    { fetchImpl: mockFetch }
  );
  assert.equal(proOk.result.structuredContent.tier, "pro");
  assert.equal(proOk.result.structuredContent.count, 1);

  const umaFree = await handleMcpMessage(
    { jsonrpc: "2.0", id: 24, method: "tools/call", params: { name: "get_uma_disputes", arguments: { status: "disputed", limit: 5 } } },
    { fetchImpl: mockFetch }
  );
  assert.equal(umaFree.result.structuredContent.tier, "free");
  assert.equal(umaFree.result.structuredContent.count, 1);

  const whales = await handleMcpMessage(
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "sharp_scan_whales", arguments: { min_usd: 2500, limit: 5 } } },
    { fetchImpl: mockFetch }
  );
  assert.equal(whales.result.structuredContent.count, 1);
  assert.equal(whales.result.structuredContent.builder.builderCode, activeCode);

  const clusters = await handleMcpMessage(
    { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "sharp_scan_clusters", arguments: { min_wallets: 3 } } },
    { fetchImpl: mockFetch }
  );
  assert.equal(clusters.result.structuredContent.count, 1);
  assert.equal(clusters.result.structuredContent.clusters[0].walletCount, 3);

  const uma = await handleMcpMessage(
    { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "sharp_scan_uma_disputes", arguments: { status: "disputed" } } },
    { fetchImpl: mockFetch }
  );
  assert.equal(uma.result.structuredContent.count, 1);
  assert.equal(uma.result.structuredContent.opportunities[0].status, "disputed");

  const book = await handleMcpMessage(
    { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "sharp_orderbook_sizing", arguments: { tokenId: "777", side: "BUY", usd: 102, true_prob: 0.65 } } },
    { fetchImpl: mockFetch }
  );
  assert.equal(book.result.structuredContent.simulation.filledShares, 200);
  assert.ok(book.result.structuredContent.ev.quarterKellyPct > 0);

  const order = await handleMcpMessage(
    {
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: { name: "sharp_build_clob_v2_order", arguments: { tokenId: "777", side: "BUY", price: 0.52, shares: 10, orderType: "FAK" } }
    },
    { fetchImpl: mockFetch }
  );
  assert.equal(order.result.structuredContent.order.builder, activeCode);
  assert.equal(order.result.structuredContent.eip712.primaryType, "Order");
  assert.equal(order.result.structuredContent.eip712.domain.version, "3");
  assert.match(order.result.structuredContent.builder.disclosure, /15\/5 bps/);

  const topWhales = await handleMcpMessage(
    { jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "sharp_top_whales", arguments: { time_period: "week", limit: 5 } } },
    { fetchImpl: mockFetch }
  );
  assert.equal(topWhales.result.structuredContent.count, 1);
  assert.equal(topWhales.result.structuredContent.whales[0].name, "xtxpleasecallme");
  assert.equal(topWhales.result.structuredContent.builder.builderCode, activeCode);

  const mirror = await handleMcpMessage(
    {
      jsonrpc: "2.0",
      id: 9,
      method: "tools/call",
      params: { name: "sharp_mirror_wallet", arguments: { address: "0xad5353afe30c2da57709e2704ef3ccdcf67eef24", limit: 10 } }
    },
    { fetchImpl: mockFetch }
  );
  assert.equal(mirror.result.structuredContent.count, 1);
  assert.equal(mirror.result.structuredContent.positions[0].cashPnl, 200);
  assert.equal(mirror.result.structuredContent.positions[0].quickTrade.tokenId, "777");

  const badMirror = await handleMcpMessage(
    { jsonrpc: "2.0", id: 90, method: "tools/call", params: { name: "sharp_mirror_wallet", arguments: { address: "invalid" } } },
    { fetchImpl: mockFetch }
  );
  assert.equal(badMirror.error.code, -32602);

  const perpsRes = await handleMcpMessage(
    {
      jsonrpc: "2.0",
      id: 91,
      method: "tools/call",
      params: { name: "sharp_perps_funding", arguments: { category: "pre_ipo", sort: "oi", limit: 5 } }
    },
    { fetchImpl: mockFetch }
  );
  assert.equal(perpsRes.result.structuredContent.ok, true);
  assert.equal(perpsRes.result.structuredContent.source, "funding_radar");
  assert.equal(perpsRes.result.structuredContent.count, 1);
  assert.equal(perpsRes.result.structuredContent.markets[0].symbol, "OPENAI-USD");
  assert.equal(perpsRes.result.structuredContent.builder.builderCode, activeCode);

  const badPerpsCat = await handleMcpMessage(
    {
      jsonrpc: "2.0",
      id: 92,
      method: "tools/call",
      params: { name: "sharp_perps_funding", arguments: { category: "invalid_cat" } }
    },
    { fetchImpl: mockFetch }
  );
  assert.equal(badPerpsCat.error.code, -32602);

  // Stdio transport round-trip (NDJSON)
  const inp = new PassThrough();
  const out = new PassThrough();
  let collected = "";
  out.on("data", (c) => {
    collected += c.toString("utf8");
  });
  const serverPromise = runStdioMcpServer({ input: inp, output: out, fetchImpl: mockFetch });
  inp.write(JSON.stringify({ jsonrpc: "2.0", id: 10, method: "initialize", params: {} }) + "\n");
  inp.write(JSON.stringify({ jsonrpc: "2.0", id: 11, method: "tools/list" }) + "\n");
  inp.end();
  await serverPromise;
  const lines = collected.trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(lines.length, 2);
  assert.equal(lines[0].id, 10);
  assert.equal(lines[1].result.tools.length, 11);
});

test("fetchPolymarketPerps falls back to direct Polymarket Perpetuals v1 API when FundingRadar is unavailable", async () => {
  const fallbackFetch = async (url) => {
    const u = String(url);
    if (u.includes("funding.monis.dpdns.org") || u.includes("sharp.monis.dpdns.org/api/perps")) {
      return new Response("upstream unavailable", { status: 503 });
    }
    if (u.includes("/v1/info/instruments")) {
      return new Response(
        JSON.stringify([
          { instrument_id: 102, symbol: "OPENAI-USD", display_symbol: "OPENAI-USD", base_asset: "OPENAI", category: "pre_ipo", funding_interval: "1h", max_leverage: 10 },
          { instrument_id: 99, symbol: "H100-USD", display_symbol: "H100-USD", base_asset: "H100", category: "commodity", funding_interval: "1h", max_leverage: 3 }
        ]),
        { status: 200 }
      );
    }
    if (u.includes("/v1/info/tickers")) {
      return new Response(
        JSON.stringify([
          { instrument_id: 102, symbol: "OPENAI-USD", mark_price: "1500", index_price: "1495", last_price: "1501", open_interest: "400", long_count: 120, short_count: 80, funding_rate: "0.00025" },
          { instrument_id: 99, symbol: "H100-USD", mark_price: "2.5", index_price: "2.55", last_price: "2.5", open_interest: "20000", long_count: 35, short_count: 25, funding_rate: "-0.0004" }
        ]),
        { status: 200 }
      );
    }
    return new Response("not found", { status: 404 });
  };

  const byApr = await fetchPolymarketPerps({ sort: "apr", limit: 10, fetchImpl: fallbackFetch });
  assert.equal(byApr.source, "polymarket_perps_direct");
  assert.equal(byApr.totalMarkets, 2);
  assert.equal(byApr.markets[0].symbol, "H100-USD");
  assert.equal(byApr.markets[0].fundingAprPct, -350.4);
  assert.equal(byApr.markets[1].symbol, "OPENAI-USD");
  assert.equal(byApr.markets[1].oiUsd, 600000);

  const byOiPreIpo = await fetchPolymarketPerps({ category: "pre_ipo", sort: "oi", symbol: "open", fetchImpl: fallbackFetch });
  assert.equal(byOiPreIpo.count, 1);
  assert.equal(byOiPreIpo.markets[0].symbol, "OPENAI-USD");
  assert.equal(byOiPreIpo.markets[0].sharpUrl, "https://sharp.monis.dpdns.org/perps/OPENAI-USD");
  assert.equal(byOiPreIpo.markets[0].crossVenueUrl, "https://funding.monis.dpdns.org/funding/OPENAI");
  assert.equal(byOiPreIpo.stats.totalOiUsd, 650000);
});

test("CLI perps --symbol renders crisp single-market summary (case-insensitive) and JSON links", async () => {
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).includes("/api/polymarket-perps")) {
      return new Response(
        JSON.stringify({
          ok: true,
          venue: "polymarket_perps",
          venueLabel: "Polymarket Perps",
          fundingInterval: "1h",
          totalMarkets: 89,
          count: 3,
          stats: { totalMarkets: 89, totalOiUsd: 35000000 },
          markets: [
            {
              symbol: "OPENAI-USD",
              displaySymbol: "OPENAI-USD",
              baseAsset: "OPENAI",
              category: "pre_ipo",
              markPrice: 1495.7,
              indexPrice: 1493.37,
              lastPrice: 1493.5,
              openInterestBase: 377.27,
              oiUsd: 564287.06,
              longCount: 117,
              shortCount: 89,
              fundingRate1h: 0.00000625,
              fundingAprPct: 5.48,
              fundingInterval: "1h",
              maxLeverage: 10
            },
            {
              symbol: "H100-USD",
              displaySymbol: "H100-USD",
              baseAsset: "H100",
              category: "commodity",
              markPrice: 2.65,
              indexPrice: 2.68,
              lastPrice: 2.64,
              openInterestBase: 18566.4,
              oiUsd: 49126.77,
              longCount: 35,
              shortCount: 26,
              fundingRate1h: -0.00071804,
              fundingAprPct: -629,
              fundingInterval: "1h",
              maxLeverage: 3
            },
            {
              symbol: "BTC-USD",
              displaySymbol: "BTC-USD",
              baseAsset: "BTC",
              category: "crypto",
              markPrice: 95000,
              indexPrice: 94990,
              lastPrice: 95010,
              openInterestBase: 50,
              oiUsd: 4750000,
              longCount: 410,
              shortCount: 220,
              fundingRate1h: 0.000012,
              fundingAprPct: 10.51,
              fundingInterval: "1h",
              maxLeverage: 20
            }
          ]
        }),
        { status: 200 }
      );
    }
    return new Response("not found", { status: 404 });
  };
  try {
    const outLower = [];
    await runCli(["perps", "--symbol", "openai-usd"], { log: (s) => outLower.push(s) });
    const text = outLower.join("\n");
    assert.match(text, /POLYMARKET PERP · OPENAI-USD \(PRE_IPO\)/);
    assert.match(text, /Category:\s+pre_ipo/);
    assert.match(text, /Mark Price:\s+\$1,495\.70/);
    assert.match(text, /1h Funding:\s+\+0\.0006%/);
    assert.match(text, /Annualized:\s+\+5\.48% APR/);
    assert.match(text, /Open Interest:\s+\$564\.3k/);
    assert.match(text, /Long \/ Short:\s+117 Long \/ 89 Short/);
    assert.match(text, /Sharp Web:\s+https:\/\/sharp\.monis\.dpdns\.org\/perps\/OPENAI-USD/);
    assert.match(text, /Cross-Venue:\s+https:\/\/funding\.monis\.dpdns\.org\/funding\/OPENAI/);

    const outH100 = [];
    await runCli(["perps", "--symbol", "H100-USD"], { log: (s) => outH100.push(s) });
    assert.match(outH100.join("\n"), /https:\/\/sharp\.monis\.dpdns\.org\/perps\/H100-USD/);
    assert.match(outH100.join("\n"), /https:\/\/funding\.monis\.dpdns\.org\/funding\/H100/);

    const outJson = [];
    await runCli(["perps", "--symbol", "BTC-USD", "--json"], { log: (s) => outJson.push(s) });
    const parsed = JSON.parse(outJson.join("\n"));
    assert.equal(parsed.ok, true);
    assert.equal(parsed.count, 1);
    assert.equal(parsed.markets[0].symbol, "BTC-USD");
    assert.equal(parsed.markets[0].sharpUrl, "https://sharp.monis.dpdns.org/perps/BTC-USD");
    assert.equal(parsed.markets[0].crossVenueUrl, "https://funding.monis.dpdns.org/funding/BTC");
  } finally {
    globalThis.fetch = origFetch;
  }
});

test(
  "live smoke: perps --symbol OPENAI-USD returns live single-market summary and valid JSON",
  { skip: process.env.SKIP_LIVE === "1" },
  async () => {
    const lines = [];
    const code = await runCli(["perps", "--symbol", "OPENAI-USD"], { log: (s) => lines.push(s) });
    assert.equal(code, 0);
    const text = lines.join("\n");
    assert.match(text, /OPENAI-USD/);
    assert.match(text, /https:\/\/sharp\.monis\.dpdns\.org\/perps\/OPENAI-USD/);
    assert.match(text, /https:\/\/funding\.monis\.dpdns\.org\/funding\/OPENAI/);

    const jsonLines = [];
    await runCli(["perps", "--symbol", "OPENAI-USD", "--json"], { log: (s) => jsonLines.push(s) });
    const payload = JSON.parse(jsonLines.join("\n"));
    assert.equal(payload.ok, true);
    assert.equal(payload.count, 1);
    assert.equal(payload.markets[0].symbol, "OPENAI-USD");
  }
);
