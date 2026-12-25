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
  normalizeUmaMarket,
  prepareClobV2Order
} from "../src/polymarket.mjs";
import { parseArgs, runCli } from "../src/cli.mjs";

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
});
