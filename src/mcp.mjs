/**
 * Zero-dependency JSON-RPC 2.0 Stdio MCP Server for @moni73/sharp-poly-cli
 *
 * Exposes all 11 Polymarket tools (matching https://sharp.monis.dpdns.org/mcp v2.4.0)
 * with dynamic Sharp Builder Code attribution:
 *   1. get_sharp_signals
 *   2. get_pro_signals
 *   3. get_uma_disputes
 *   4. sharp_scan_whales
 *   5. sharp_scan_clusters
 *   6. sharp_scan_uma_disputes
 *   7. sharp_orderbook_sizing
 *   8. sharp_build_clob_v2_order
 *   9. sharp_top_whales
 *  10. sharp_mirror_wallet
 *  11. sharp_perps_funding
 */
import {
  CLOB_API,
  SHARP_API_BASE,
  analyzeOrderbook,
  detectClusters,
  detectWhales,
  fetchJson,
  fetchPolymarketPerps,
  fetchRecentTrades,
  fetchSharpBuilderConfig,
  fetchSharpProSignals,
  fetchSharpSignals,
  fetchTopWhales,
  fetchUmaDisputes,
  fetchWalletPositions,
  prepareClobV2Order,
  resolveAssetId,
  toNum
} from "./polymarket.mjs";

export const MCP_SERVER_INFO = Object.freeze({
  name: "sharp-polymarket",
  version: "1.4.0"
});

export const CLOB_V2_EIP712_TYPES = Object.freeze({
  Order: [
    { name: "salt", type: "uint256" },
    { name: "maker", type: "address" },
    { name: "signer", type: "address" },
    { name: "tokenId", type: "uint256" },
    { name: "makerAmount", type: "uint256" },
    { name: "takerAmount", type: "uint256" },
    { name: "side", type: "uint8" },
    { name: "signatureType", type: "uint8" },
    { name: "timestamp", type: "uint256" },
    { name: "metadata", type: "bytes32" },
    { name: "builder", type: "bytes32" }
  ]
});

export const MCP_TOOLS = [
  {
    name: "get_sharp_signals",
    description:
      "Free preview of the Sharp prediction-market feed: top 8 sharp-move and whale-cluster signals. Wallet addresses are masked.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true
    },
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "integer", minimum: 1, maximum: 8, default: 8, description: "Number of headline signals to return (max 8)." }
      },
      additionalProperties: false
    }
  },
  {
    name: "get_pro_signals",
    description:
      "Full Sharp Pro feed: up to 50 signals, full wallet addresses, cluster breakdowns, and minUsd/minScore/query filters. Requires a Sharp Pro key.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true
    },
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "integer", minimum: 1, maximum: 50, description: "Number of Pro signals to return (1-50)." },
        minUsd: { type: "number", minimum: 0, description: "Minimum signal notional in USD." },
        minScore: { type: "number", minimum: 0, maximum: 100, description: "Minimum Sharp conviction score (0-100)." },
        query: { type: "string", description: "Optional market title/slug substring filter." },
        kind: { type: "string", enum: ["trade", "cluster"], description: "Signal kind filter." },
        flag: {
          type: "string",
          enum: ["CONVICTION_WHALE", "LIQUIDITY_SHOCK", "WALLET_CLUSTER", "LONGSHOT_SNIPE", "NEAR_EXPIRY_SWEEP", "WHALE_TRADE"],
          description: "Optional Sharp signal flag filter."
        },
        apiKey: { type: "string", description: "Sharp Pro key (or set SHARP_PRO_API_KEY env var)." }
      },
      additionalProperties: false
    }
  },
  {
    name: "get_uma_disputes",
    description:
      "Free OracleWatch feed: live Polymarket UMA optimistic-oracle disputes and proposed resolutions, ranked by disputeScore with challenge spread, dispute rounds, YES/NO odds, volume, liquidity, UMA bond, and flags.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true
    },
    inputSchema: {
      type: "object",
      properties: {
        status: { type: "string", enum: ["all", "disputed", "proposed"], default: "all", description: "Filter by UMA resolution status." },
        limit: { type: "integer", minimum: 1, maximum: 20, default: 8, description: "Number of OracleWatch opportunities to return (max 20)." },
        min_volume: { type: "number", minimum: 0, default: 0, description: "Minimum market volume in USD." }
      },
      additionalProperties: false
    }
  },
  {
    name: "sharp_scan_whales",
    description:
      "Live Polymarket whale print scanner. Returns recent large single-wallet trades filterable by min_usd, limit, and keyword query.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true
    },
    inputSchema: {
      type: "object",
      properties: {
        min_usd: { type: "number", minimum: 0, default: 2500, description: "Minimum whale trade notional in USD." },
        limit: { type: "integer", minimum: 1, maximum: 50, default: 15, description: "Maximum whale prints to return." },
        pages: { type: "integer", minimum: 1, maximum: 5, default: 2, description: "Trade pages to scan (1-5)." },
        query: { type: "string", description: "Optional market title or slug substring filter." }
      },
      additionalProperties: false
    }
  },
  {
    name: "sharp_scan_clusters",
    description:
      "Multi-wallet smart-money convergence detector on Polymarket. Finds distinct wallets piling into the same outcome within a sliding time window.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true
    },
    inputSchema: {
      type: "object",
      properties: {
        min_wallets: { type: "integer", minimum: 2, maximum: 50, default: 3, description: "Minimum distinct wallets." },
        window_seconds: { type: "integer", minimum: 60, maximum: 86400, default: 3600, description: "Sliding convergence window in seconds." },
        min_usd: { type: "number", minimum: 0, default: 1000, description: "Minimum combined cluster notional in USD." },
        limit: { type: "integer", minimum: 1, maximum: 25, default: 10, description: "Maximum clusters to return." },
        pages: { type: "integer", minimum: 1, maximum: 5, default: 2, description: "Trade pages to scan (1-5)." },
        query: { type: "string", description: "Optional market title or slug substring filter." }
      },
      additionalProperties: false
    }
  },
  {
    name: "sharp_scan_uma_disputes",
    description:
      "UMA Optimistic Oracle (OracleWatch) dispute & challenge-window spread radar on Polymarket. Ranked by disputeScore.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true
    },
    inputSchema: {
      type: "object",
      properties: {
        status: { type: "string", enum: ["all", "disputed", "proposed"], default: "all", description: "UMA status filter." },
        limit: { type: "integer", minimum: 1, maximum: 30, default: 15, description: "Maximum markets to return." },
        min_volume: { type: "number", minimum: 0, default: 0, description: "Minimum market volume in USD." }
      },
      additionalProperties: false
    }
  },
  {
    name: "sharp_orderbook_sizing",
    description:
      "Live Polymarket CLOB V2 orderbook depth, VWAP fill simulation, slippage (bps), and optional EV / Quarter-Kelly position sizing.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true
    },
    inputSchema: {
      type: "object",
      properties: {
        tokenId: { type: "string", description: "Numeric Polymarket outcome tokenId / positionId." },
        slug: { type: "string", description: "Polymarket market slug (alternative to tokenId)." },
        outcome: { type: "string", default: "Yes", description: "Outcome label when resolving by slug." },
        side: { type: "string", enum: ["BUY", "SELL"], default: "BUY", description: "Order side to simulate." },
        usd: { type: "number", minimum: 1, default: 100, description: "Notional order size in USD to simulate." },
        true_prob: { type: "number", minimum: 0.001, maximum: 0.999, description: "Optional estimated true probability (0-1) for EV & Quarter-Kelly sizing." }
      },
      additionalProperties: false
    }
  },
  {
    name: "sharp_build_clob_v2_order",
    description:
      "Builds an unsigned non-custodial Polymarket CLOB V2 EIP-712 Order payload with Sharp's live builderCode (fetched dynamically from sharp.monis.dpdns.org/api/builder/config, 15 bps taker / 5 bps maker transparent disclosure) for local wallet signing.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true
    },
    inputSchema: {
      type: "object",
      properties: {
        tokenId: { type: "string", description: "Numeric Polymarket outcome tokenId / positionId." },
        slug: { type: "string", description: "Polymarket market slug (alternative to tokenId)." },
        outcome: { type: "string", default: "Yes", description: "Outcome label when resolving by slug." },
        side: { type: "string", enum: ["BUY", "SELL"], default: "BUY", description: "Order side." },
        price: { type: "number", minimum: 0.001, maximum: 0.999, description: "Limit price between 0 and 1." },
        usd: { type: "number", minimum: 0.01, description: "Order notional in USD (provide usd or shares)." },
        shares: { type: "number", minimum: 0.01, description: "Order share quantity (provide usd or shares)." },
        orderType: { type: "string", enum: ["GTC", "FAK"], default: "GTC", description: "Order time-in-force (GTC maker or FAK taker)." },
        signatureType: { type: "integer", enum: [0, 1, 2], default: 0, description: "Polymarket signatureType (0=EOA, 1=PolyProxy, 2=Safe)." },
        maker: { type: "string", description: "Optional Polygon maker address (0x...)." },
        signer: { type: "string", description: "Optional Polygon signer address (0x...)." },
        builderCode: { type: "string", description: "Optional bytes32 builderCode override." }
      },
      required: ["price"],
      additionalProperties: false
    }
  },
  {
    name: "sharp_top_whales",
    description:
      "Top profitable Polymarket whales leaderboard from Data API v2 (day/week/month/all) with PnL, volume, wallet address, and Copy Whales mirror URLs.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true
    },
    inputSchema: {
      type: "object",
      properties: {
        time_period: { type: "string", enum: ["day", "week", "month", "all"], default: "week", description: "Leaderboard time window." },
        sort_by: { type: "string", enum: ["PNL", "VOLUME"], default: "PNL", description: "Sort by PNL or VOLUME." },
        limit: { type: "integer", minimum: 1, maximum: 25, default: 15, description: "Number of whales to return (1-25)." }
      },
      additionalProperties: false
    }
  },
  {
    name: "sharp_mirror_wallet",
    description:
      "Inspects any Polymarket 0x wallet's live open positions (market title, slug, outcome, tokenId, size, avgPrice, curPrice, cashPnl, percentPnl, endDate) plus Quick Trade CLOB V2 mirror params.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true
    },
    inputSchema: {
      type: "object",
      properties: {
        address: { type: "string", description: "Polygon/Polymarket 0x wallet address (42 chars)." },
        limit: { type: "integer", minimum: 1, maximum: 50, default: 20, description: "Max open positions to return (1-50)." },
        sort_by: { type: "string", enum: ["CURRENT_VALUE", "CASHPNL", "PERCENTPNL", "SIZE"], default: "CURRENT_VALUE", description: "Position sort order." }
      },
      required: ["address"],
      additionalProperties: false
    }
  },
  {
    name: "sharp_perps_funding",
    description:
      "Live Polymarket Perps funding rates, open interest (USD), mark/index prices, and L/S trader counts across 89 perpetual markets (Pre-IPO, GPU/commodity, equity, index, crypto).",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true
    },
    inputSchema: {
      type: "object",
      properties: {
        category: {
          type: "string",
          enum: ["all", "pre_ipo", "crypto", "equity", "commodity", "index"],
          default: "all",
          description: "Market category filter."
        },
        sort: {
          type: "string",
          enum: ["apr", "oi"],
          default: "apr",
          description: "Sort order: apr (absolute funding APR) or oi (USD open interest)."
        },
        symbol: {
          type: "string",
          description: "Optional symbol or base asset substring filter (e.g. OPENAI, H100, BTC)."
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 100,
          default: 15,
          description: "Maximum markets to return (1-100)."
        }
      },
      additionalProperties: false
    }
  }
];

function rpcOk(id, result) {
  return { jsonrpc: "2.0", id, result };
}

function rpcErr(id, code, message, data) {
  const error = { code, message };
  if (data !== undefined) error.data = data;
  return { jsonrpc: "2.0", id, error };
}

function toolResult(payload, isError = false) {
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    structuredContent: payload,
    isError
  };
}

function clampInt(raw, fallback, min, max) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

export async function handleMcpMessage(message, { fetchImpl = globalThis.fetch } = {}) {
  if (!message || typeof message !== "object" || Array.isArray(message)) {
    return rpcErr(null, -32600, "Invalid Request");
  }
  const { id = null, method, params = {} } = message;
  if (method === "notifications/initialized" || method === "notifications/cancelled") {
    return null;
  }
  if (method === "initialize") {
    return rpcOk(id, {
      protocolVersion: "2025-03-26",
      capabilities: { tools: { listChanged: false } },
      serverInfo: MCP_SERVER_INFO,
      instructions:
        "Sharp Polymarket MCP (11 tools, parity with sharp.monis.dpdns.org/mcp v2.4.0) provides Sharp signal feeds (get_sharp_signals, get_pro_signals), live whale prints (sharp_scan_whales), top whales leaderboard (sharp_top_whales), live wallet position mirroring (sharp_mirror_wallet), multi-wallet convergence clusters (sharp_scan_clusters), UMA Optimistic Oracle disputes (get_uma_disputes, sharp_scan_uma_disputes), Polymarket Perps funding & OI across 89 markets (sharp_perps_funding), CLOB V2 orderbook EV/Quarter-Kelly sizing (sharp_orderbook_sizing), and unsigned non-custodial CLOB V2 EIP-712 order payloads with Sharp builderCode attribution (sharp_build_clob_v2_order)."
    });
  }
  if (method === "ping") return rpcOk(id, {});
  if (method === "tools/list") return rpcOk(id, { tools: MCP_TOOLS });

  if (method === "tools/call") {
    const name = params?.name;
    const args = params?.arguments && typeof params.arguments === "object" ? params.arguments : {};

    try {
      if (name === "get_sharp_signals") {
        const limit = clampInt(args.limit, 8, 1, 8);
        const [feed, builder] = await Promise.all([
          fetchSharpSignals({ limit, fetchImpl }),
          fetchSharpBuilderConfig({ fetchImpl })
        ]);
        return rpcOk(id, toolResult({ ok: true, ...feed, builder }));
      }

      if (name === "get_pro_signals") {
        const apiKey = String(args.apiKey || process.env.SHARP_PRO_API_KEY || "").trim();
        if (!apiKey) {
          return rpcErr(
            id,
            -32001,
            "A Sharp Pro key is required (arguments.apiKey or SHARP_PRO_API_KEY env var). Use get_sharp_signals or sharp_scan_whales for free live signals."
          );
        }
        const data = await fetchSharpProSignals({
          limit: clampInt(args.limit, 25, 1, 50),
          minUsd: args.minUsd,
          minScore: args.minScore,
          query: args.query,
          kind: args.kind,
          flag: args.flag,
          apiKey,
          fetchImpl
        });
        return rpcOk(id, toolResult({ ok: true, ...data }));
      }

      if (name === "get_uma_disputes") {
        const status = String(args.status || "all").toLowerCase();
        if (!["all", "disputed", "proposed"].includes(status)) {
          return rpcErr(id, -32602, "status must be one of: all, disputed, proposed.");
        }
        const limit = clampInt(args.limit, 8, 1, 20);
        const minVolume = Math.max(0, toNum(args.min_volume ?? 0));
        const [uma, builder] = await Promise.all([
          fetchUmaDisputes({ status, limit: 30, fetchImpl }),
          fetchSharpBuilderConfig({ fetchImpl })
        ]);
        const rows = Array.isArray(uma) ? uma : Array.isArray(uma?.opportunities) ? uma.opportunities : [];
        const opportunities = rows
          .filter((m) => Number(m.volumeUsd || 0) >= minVolume)
          .slice(0, limit);
        return rpcOk(
          id,
          toolResult({
            ok: true,
            tier: "free",
            count: opportunities.length,
            summary: {
              disputed: rows.filter((m) => m.status === "disputed").length,
              proposed: rows.filter((m) => m.status === "proposed").length,
              returned: opportunities.length,
              available: rows.length
            },
            filters: { status, limit, min_volume: minVolume },
            opportunities,
            builder
          })
        );
      }

      if (name === "sharp_top_whales") {
        const timePeriod = String(args.time_period || "week").toLowerCase();
        if (!["day", "week", "month", "all"].includes(timePeriod)) {
          return rpcErr(id, -32602, "time_period must be one of: day, week, month, all.");
        }
        const sortBy = String(args.sort_by || "PNL").toUpperCase();
        if (!["PNL", "VOLUME"].includes(sortBy)) {
          return rpcErr(id, -32602, "sort_by must be PNL or VOLUME.");
        }
        const limit = clampInt(args.limit, 15, 1, 25);
        const [lb, builder] = await Promise.all([
          fetchTopWhales({ period: timePeriod, sortBy, limit, fetchImpl }),
          fetchSharpBuilderConfig({ fetchImpl })
        ]);
        return rpcOk(id, toolResult({ ok: true, ...lb, builder }));
      }

      if (name === "sharp_mirror_wallet") {
        const address = String(args.address || "").trim();
        if (!/^0x[0-9a-fA-F]{40}$/.test(address)) {
          return rpcErr(id, -32602, "address must be a valid 0x-prefixed 40-hex-character EVM wallet address.");
        }
        const limit = clampInt(args.limit, 20, 1, 50);
        const sortBy = String(args.sort_by || "CURRENT_VALUE").toUpperCase();
        const [mirror, builder] = await Promise.all([
          fetchWalletPositions(address, { limit, sortBy, fetchImpl }),
          fetchSharpBuilderConfig({ fetchImpl })
        ]);
        return rpcOk(id, toolResult({ ok: true, ...mirror, builder }));
      }

      if (name === "sharp_perps_funding") {
        const category = String(args.category || "all").toLowerCase();
        if (!["all", "pre_ipo", "crypto", "equity", "commodity", "index"].includes(category)) {
          return rpcErr(id, -32602, "category must be one of: all, pre_ipo, crypto, equity, commodity, index.");
        }
        const sort = String(args.sort || "apr").toLowerCase();
        if (!["apr", "oi"].includes(sort)) {
          return rpcErr(id, -32602, "sort must be apr or oi.");
        }
        const symbol = String(args.symbol || "").trim();
        const limit = clampInt(args.limit, 15, 1, 100);
        const [perps, builder] = await Promise.all([
          fetchPolymarketPerps({ category, sort, symbol, limit, fetchImpl }),
          fetchSharpBuilderConfig({ fetchImpl })
        ]);
        return rpcOk(id, toolResult({ ok: true, ...perps, builder }));
      }

      if (name === "sharp_scan_whales") {
        const minUsd = Math.max(0, toNum(args.min_usd ?? 2500));
        const limit = clampInt(args.limit, 15, 1, 50);
        const pages = clampInt(args.pages, 2, 1, 5);
        const query = String(args.query || "").trim().toLowerCase();
        const [trades, builder] = await Promise.all([
          fetchRecentTrades({ pages, fetchImpl }),
          fetchSharpBuilderConfig({ fetchImpl })
        ]);
        const filtered = query
          ? trades.filter(
              (t) =>
                String(t.title || "").toLowerCase().includes(query) ||
                String(t.slug || "").toLowerCase().includes(query)
            )
          : trades;
        const whales = detectWhales(filtered, { minUsd, limit });
        return rpcOk(
          id,
          toolResult({
            ok: true,
            scannedTrades: trades.length,
            count: whales.length,
            filters: { min_usd: minUsd, limit, pages, query: query || null },
            whales,
            builder
          })
        );
      }

      if (name === "sharp_scan_clusters") {
        const minWallets = clampInt(args.min_wallets, 3, 2, 50);
        const windowSeconds = clampInt(args.window_seconds, 3600, 60, 86400);
        const minUsd = Math.max(0, toNum(args.min_usd ?? 1000));
        const limit = clampInt(args.limit, 10, 1, 25);
        const pages = clampInt(args.pages, 2, 1, 5);
        const query = String(args.query || "").trim().toLowerCase();
        const [trades, builder] = await Promise.all([
          fetchRecentTrades({ pages, fetchImpl }),
          fetchSharpBuilderConfig({ fetchImpl })
        ]);
        const filtered = query
          ? trades.filter(
              (t) =>
                String(t.title || "").toLowerCase().includes(query) ||
                String(t.slug || "").toLowerCase().includes(query)
            )
          : trades;
        const clusters = detectClusters(filtered, {
          minWallets,
          windowSeconds,
          minTotalUsd: minUsd,
          limit
        });
        return rpcOk(
          id,
          toolResult({
            ok: true,
            scannedTrades: trades.length,
            count: clusters.length,
            filters: { min_wallets: minWallets, window_seconds: windowSeconds, min_usd: minUsd, limit, query: query || null },
            clusters,
            builder
          })
        );
      }

      if (name === "sharp_scan_uma_disputes") {
        const status = String(args.status || "all").toLowerCase();
        if (!["all", "disputed", "proposed"].includes(status)) {
          return rpcErr(id, -32602, "status must be one of: all, disputed, proposed.");
        }
        const limit = clampInt(args.limit, 15, 1, 30);
        const minVolume = Math.max(0, toNum(args.min_volume ?? 0));
        const [uma, builder] = await Promise.all([
          fetchUmaDisputes({ status, limit: 30, fetchImpl }),
          fetchSharpBuilderConfig({ fetchImpl })
        ]);
        const rows = Array.isArray(uma) ? uma : Array.isArray(uma?.opportunities) ? uma.opportunities : [];
        const opportunities = rows
          .filter((m) => Number(m.volumeUsd || 0) >= minVolume)
          .slice(0, limit);
        return rpcOk(
          id,
          toolResult({
            ok: true,
            count: opportunities.length,
            summary: {
              disputed: rows.filter((m) => m.status === "disputed").length,
              proposed: rows.filter((m) => m.status === "proposed").length,
              returned: opportunities.length,
              available: rows.length
            },
            filters: { status, limit, min_volume: minVolume },
            opportunities,
            builder
          })
        );
      }

      if (name === "sharp_orderbook_sizing") {
        const side = String(args.side || "BUY").toUpperCase();
        if (!["BUY", "SELL"].includes(side)) {
          return rpcErr(id, -32602, "side must be BUY or SELL.");
        }
        const usd = Math.max(1, toNum(args.usd ?? 100));
        const trueProb =
          args.true_prob !== undefined && args.true_prob !== null && args.true_prob !== ""
            ? toNum(args.true_prob)
            : null;
        if (trueProb !== null && !(trueProb > 0 && trueProb < 1)) {
          return rpcErr(id, -32602, "true_prob must be strictly between 0 and 1.");
        }
        const resolved = await resolveAssetId({
          tokenId: args.tokenId || "",
          slug: args.slug || "",
          outcome: args.outcome || "Yes",
          fetchImpl
        });
        const [book, builder] = await Promise.all([
          fetchJson(`${CLOB_API}/book?token_id=${encodeURIComponent(resolved.assetId)}`, { fetchImpl }),
          fetchSharpBuilderConfig({ fetchImpl })
        ]);
        const analysis = analyzeOrderbook(book, {
          side,
          usd,
          trueProb,
          builderFeeBps: builder.takerFeeBps ?? 15
        });
        return rpcOk(
          id,
          toolResult({
            ok: true,
            market: resolved.market,
            ...analysis,
            builder
          })
        );
      }

      if (name === "sharp_build_clob_v2_order") {
        const side = String(args.side || "BUY").toUpperCase();
        if (!["BUY", "SELL"].includes(side)) {
          return rpcErr(id, -32602, "side must be BUY or SELL.");
        }
        const price = toNum(args.price);
        if (!(price > 0 && price < 1)) {
          return rpcErr(id, -32602, "price must be strictly between 0 and 1.");
        }
        const prepared = await prepareClobV2Order({
          tokenId: args.tokenId || "",
          slug: args.slug || "",
          outcome: String(args.outcome || "Yes"),
          side,
          price,
          usd: args.usd !== undefined ? toNum(args.usd) : null,
          shares: args.shares !== undefined ? toNum(args.shares) : null,
          orderType: String(args.orderType || "GTC").toUpperCase(),
          signatureType: Number(args.signatureType ?? 0),
          maker: String(args.maker || ""),
          signer: String(args.signer || ""),
          builderCode: String(args.builderCode || ""),
          fetchImpl
        });
        const takerBps = 15;
        const makerBps = 5;
        return rpcOk(
          id,
          toolResult({
            ok: true,
            nonCustodial: true,
            ...prepared,
            eip712: {
              primaryType: "Order",
              domain: prepared.domain,
              types: CLOB_V2_EIP712_TYPES,
              message: {
                ...prepared.order,
                side: prepared.order.side === "SELL" ? 1 : 0
              }
            },
            builder: {
              ...prepared.builder,
              takerFeeBps: takerBps,
              makerFeeBps: makerBps,
              disclosure: `Non-custodial Polymarket CLOB V2 order routing. Client wallet signs EIP-712 orders locally; Sharp never holds private keys or funds. Transparent builder fee: ${(takerBps / 100).toFixed(2)}% taker / ${(makerBps / 100).toFixed(2)}% maker (${takerBps}/${makerBps} bps).`
            },
            submitEndpoint: `${SHARP_API_BASE}/api/trade/submit`
          })
        );
      }

      return rpcErr(id, -32602, `Unknown tool: ${String(name)}`);
    } catch (err) {
      return rpcOk(id, toolResult({ ok: false, error: String(err?.message || err) }, true));
    }
  }

  return rpcErr(id, -32601, `Method not found: ${String(method)}`);
}

export async function runStdioMcpServer({
  input = process.stdin,
  output = process.stdout,
  fetchImpl = globalThis.fetch
} = {}) {
  let buffer = "";
  let useContentLength = false;

  const writeResponse = (resp) => {
    if (!resp) return;
    const json = JSON.stringify(resp);
    if (useContentLength) {
      const len = Buffer.byteLength(json, "utf8");
      output.write(`Content-Length: ${len}\r\n\r\n${json}`);
    } else {
      output.write(`${json}\n`);
    }
  };

  const dispatchPayload = async (raw) => {
    const trimmed = raw.trim();
    if (!trimmed) return;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      writeResponse(rpcErr(null, -32700, "Parse error"));
      return;
    }
    if (Array.isArray(parsed)) {
      const results = (await Promise.all(parsed.map((m) => handleMcpMessage(m, { fetchImpl })))).filter(Boolean);
      if (results.length) writeResponse(results);
    } else {
      const result = await handleMcpMessage(parsed, { fetchImpl });
      if (result) writeResponse(result);
    }
  };

  let chain = Promise.resolve();

  const processBuffer = () => {
    while (buffer.length > 0) {
      if (buffer.startsWith("Content-Length:") || buffer.startsWith("content-length:")) {
        useContentLength = true;
        const sepIdx = buffer.indexOf("\r\n\r\n");
        if (sepIdx === -1) return;
        const header = buffer.slice(0, sepIdx);
        const match = header.match(/content-length:\s*(\d+)/i);
        if (!match) {
          buffer = buffer.slice(sepIdx + 4);
          continue;
        }
        const len = Number(match[1]);
        const bodyStart = sepIdx + 4;
        const remainingBytes = Buffer.byteLength(buffer.slice(bodyStart), "utf8");
        if (remainingBytes < len) return;
        const buf = Buffer.from(buffer.slice(bodyStart), "utf8");
        const payload = buf.subarray(0, len).toString("utf8");
        buffer = buf.subarray(len).toString("utf8");
        chain = chain.then(() => dispatchPayload(payload));
      } else {
        const nlIdx = buffer.indexOf("\n");
        if (nlIdx === -1) return;
        const line = buffer.slice(0, nlIdx);
        buffer = buffer.slice(nlIdx + 1);
        if (line.trim()) {
          chain = chain.then(() => dispatchPayload(line));
        }
      }
    }
  };

  return new Promise((resolve, reject) => {
    input.setEncoding("utf8");
    input.on("data", (chunk) => {
      buffer += chunk;
      processBuffer();
    });
    input.on("end", async () => {
      try {
        if (buffer.trim()) {
          const rest = buffer;
          buffer = "";
          chain = chain.then(() => dispatchPayload(rest));
        }
        await chain;
        resolve();
      } catch (err) {
        reject(err);
      }
    });
    input.on("error", reject);
  });
}
