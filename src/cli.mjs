/**
 * CLI runner for @moni73/sharp-poly-cli
 */
import {
  CLOB_API,
  analyzeOrderbook,
  detectClusters,
  detectWhales,
  executeClobV2Order,
  fetchJson,
  fetchPolymarketPerps,
  fetchRecentTrades,
  fetchSharpBuilderConfig,
  fetchTopWhales,
  fetchUmaDisputes,
  fetchWalletPositions,
  prepareClobV2Order,
  resolveAssetId
} from "./polymarket.mjs";
import { runStdioMcpServer } from "./mcp.mjs";

const HELP = `sharp-poly — Polymarket CLOB V2 Whale Radar, UMA OracleWatch & Non-Custodial Trader CLI

USAGE
  sharp-poly <command> [options]

COMMANDS
  whales     Live Polymarket whale print scanner
             Options: --min-usd <2500> --limit <15> --pages <2> --watch <sec> --json

  top-whales Top profitable Polymarket whales leaderboard (Data API v2)
             Options: --period <day|week|month|all> --sort <PNL|VOLUME> --limit <15> --watch <sec> --json

  mirror     Inspect & mirror any Polymarket 0x wallet's live open positions
             Usage: sharp-poly mirror <0xWalletAddress> [--limit 20] [--sort CURRENT_VALUE|CASHPNL|PERCENTPNL|SIZE] [--all] [--json]

  clusters   Multi-wallet smart-money convergence detector (3+ wallets, sliding window)
             Options: --min-wallets <3> --window <3600> --min-usd <1000> --limit <10> --json

  uma        UMA Optimistic Oracle (OracleWatch) dispute & challenge-window spread radar
             Options: --status <all|disputed|proposed> --limit <15> --json

  perps      Live Polymarket Perps funding rates, OI & L/S counts (89 markets: Pre-IPO, GPU/commodity, equity, index, crypto)
             Options: --category <all|pre_ipo|crypto|equity|commodity|index> --sort <apr|oi> --symbol <sym> --limit <15> --watch <sec> --json
             Single market: sharp-poly perps --symbol OPENAI-USD

  book       Live CLOB V2 orderbook depth, VWAP slippage & optional EV/Kelly calculator
             Usage: sharp-poly book <tokenId|slug> [--outcome Yes] [--usd 100] [--side BUY|SELL] [--prob 0.65] [--json]

  trade      Non-custodial CLOB V2 order builder & router (dry-run by default; --execute signs locally via POLY_PRIVATE_KEY)
             Usage: sharp-poly trade --token <id>|--slug <slug> --side BUY|SELL --price <0.52> --usd <25>|--shares <50>
             Options: --outcome <Yes> --type <GTC|FAK> --sig-type <0|1|2> --maker <0x...> --builder-code <0x...> --execute --json

  builder    Show live Sharp Builder Attribution status, transparent fee schedule (15/5 bps), and CLOB V2 contracts

  mcp        Run zero-dependency JSON-RPC 2.0 stdio MCP server (11 Polymarket tools for Claude, Cursor, VS Code)

EXAMPLES
  npx @moni73/sharp-poly-cli whales --min-usd 5000 --limit 10
  npx @moni73/sharp-poly-cli top-whales --period week --limit 10
  npx @moni73/sharp-poly-cli mirror 0xad5353afe30c2da57709e2704ef3ccdcf67eef24
  npx @moni73/sharp-poly-cli clusters --min-wallets 3
  npx @moni73/sharp-poly-cli uma --status disputed
  npx @moni73/sharp-poly-cli perps --symbol OPENAI-USD
  npx @moni73/sharp-poly-cli perps --category pre_ipo --limit 10
  npx @moni73/sharp-poly-cli book <tokenId> --usd 250 --prob 0.62
  npx @moni73/sharp-poly-cli trade --slug <market-slug> --side BUY --price 0.52 --usd 25
  npx @moni73/sharp-poly-cli mcp

TRANSPARENCY
  100% non-custodial. Private keys (POLY_PRIVATE_KEY) are only used locally when --execute is passed and never leave your machine.
  Routed orders attach Sharp's Polymarket CLOB V2 builder code (15 bps taker / 5 bps maker) unless overridden with --builder-code.
  Web dashboard & Telegram Mini-App: https://sharp.monis.dpdns.org
`;

export function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      flags.help = true;
    } else if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq !== -1) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("--")) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positionals.push(arg);
    }
  }
  return { command: positionals[0] || "help", positionals: positionals.slice(1), flags };
}

function usd(n) {
  const v = Number(n || 0);
  if (v >= 1_000_000) return `$${(v / 1_000_000).toFixed(2)}M`;
  if (v >= 10_000) return `$${(v / 1_000).toFixed(1)}k`;
  return `$${v.toLocaleString("en-US", { maximumFractionDigits: 2 })}`;
}

function trunc(str, max) {
  const s = String(str || "");
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function ago(ts) {
  const s = Math.max(0, Math.floor(Date.now() / 1000) - Number(ts || 0));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.round(s / 60)}m`;
  return `${(s / 3600).toFixed(1)}h`;
}

function fmtPrice(p) {
  const v = Number(p || 0);
  if (!Number.isFinite(v) || v === 0) return "$0";
  if (v >= 1000) return `$${v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  if (v >= 1) return `$${v.toFixed(2)}`;
  return `$${v.toFixed(4)}`;
}

function fmtBaseAmount(n) {
  const v = Number(n || 0);
  if (!Number.isFinite(v)) return "0";
  if (Math.abs(v) >= 1000) return v.toLocaleString("en-US", { maximumFractionDigits: 2 });
  if (Math.abs(v) >= 1) return v.toFixed(2);
  return v.toFixed(4);
}

async function cmdPerps(positionals, flags, io) {
  const category = String(flags.category || "all").toLowerCase();
  const sort = String(flags.sort || "apr").toLowerCase();
  const rawSymbol = flags.symbol === true ? "" : String(flags.symbol || positionals[0] || "").trim();
  const limit = Number(flags.limit ?? 15);
  const data = await fetchPolymarketPerps({ category, sort, symbol: rawSymbol, limit });
  if (flags.json) {
    io.log(JSON.stringify({ ok: true, ...data }, null, 2));
    return;
  }
  if (!data.markets.length) {
    io.log(
      rawSymbol
        ? `No Polymarket Perps market matched "${rawSymbol}". Browse all 89 markets: https://sharp.monis.dpdns.org/perps`
        : "No Polymarket Perps markets matched the current filter."
    );
    return;
  }

  if (rawSymbol && data.markets.length === 1) {
    const m = data.markets[0];
    const sym = String(m.symbol || m.displaySymbol || rawSymbol).toUpperCase();
    const base = String(m.baseAsset || sym.split("-")[0] || "").toUpperCase();
    const cat = String(m.category || "other").toLowerCase();
    const rate1hPct = Number(m.fundingRate1h || 0) * 100;
    const rate1hStr = `${rate1hPct >= 0 ? "+" : ""}${rate1hPct.toFixed(4)}%`;
    const apr = Number(m.fundingAprPct || 0);
    const aprStr = `${apr >= 0 ? "+" : ""}${apr.toFixed(2)}%`;
    const sharpUrl = m.sharpUrl || `https://sharp.monis.dpdns.org/perps/${encodeURIComponent(sym)}`;
    const crossVenueUrl = m.crossVenueUrl || `https://funding.monis.dpdns.org/funding/${encodeURIComponent(base)}`;
    const levStr = m.maxLeverage ? `, max ${m.maxLeverage}x` : "";
    io.log(`POLYMARKET PERP · ${sym} (${cat.toUpperCase()})`);
    io.log(`Symbol:        ${sym} (base: ${base}${levStr}, ${m.fundingInterval || "1h"} funding)`);
    io.log(`Category:      ${cat}`);
    io.log(`Mark Price:    ${fmtPrice(m.markPrice)} (index ${fmtPrice(m.indexPrice)}, last ${fmtPrice(m.lastPrice)})`);
    io.log(`1h Funding:    ${rate1hStr}`);
    io.log(`Annualized:    ${aprStr} APR`);
    io.log(`Open Interest: ${usd(m.oiUsd)} (${fmtBaseAmount(m.openInterestBase)} ${base})`);
    io.log(`Long / Short:  ${m.longCount ?? 0} Long / ${m.shortCount ?? 0} Short traders`);
    io.log(`Sharp Web:     ${sharpUrl}`);
    io.log(`Cross-Venue:   ${crossVenueUrl}`);
    return;
  }

  const totalOi = usd(data.stats?.totalOiUsd || 0);
  io.log(
    `POLYMARKET PERPS · ${data.count}/${data.totalMarkets} markets (cat=${data.category}, sort=${data.sort}, total OI=${totalOi})\n`
  );
  io.log(
    `${"SYMBOL".padEnd(14)} ${"CATEGORY".padEnd(10)} ${"MARK".padStart(10)} ${"OI USD".padStart(10)} ${"L/S".padStart(9)} ${"1H RATE".padStart(10)} ${"APR".padStart(9)}`
  );
  for (const m of data.markets) {
    const rate1hPct = Number(m.fundingRate1h || 0) * 100;
    const rate1hStr = `${rate1hPct >= 0 ? "+" : ""}${rate1hPct.toFixed(4)}%`;
    const apr = Number(m.fundingAprPct || 0);
    const aprStr = `${apr >= 0 ? "+" : ""}${apr.toFixed(1)}%`;
    const ls = `${m.longCount ?? 0}/${m.shortCount ?? 0}`;
    io.log(
      `${trunc(m.symbol, 14).padEnd(14)} ${trunc(m.category, 10).padEnd(10)} ${fmtPrice(m.markPrice).padStart(10)} ${usd(m.oiUsd).padStart(10)} ${ls.padStart(9)} ${rate1hStr.padStart(10)} ${aprStr.padStart(9)}`
    );
  }
  if (rawSymbol && data.markets[0]) {
    const top = data.markets[0];
    io.log(
      `\nTop match: ${top.sharpUrl || `https://sharp.monis.dpdns.org/perps/${encodeURIComponent(top.symbol)}`}  |  Cross-Venue: ${top.crossVenueUrl || `https://funding.monis.dpdns.org/funding/${encodeURIComponent(top.baseAsset || top.symbol.split("-")[0])}`}`
    );
  } else {
    const sampleSym = data.markets[0]?.symbol || "OPENAI-USD";
    io.log(`\nInspect single market: sharp-poly perps --symbol ${sampleSym}  |  Web: https://sharp.monis.dpdns.org/perps`);
  }
}

async function cmdTopWhales(flags, io) {
  const period = String(flags.period || flags["time-period"] || "week").toLowerCase();
  const sortBy = String(flags.sort || flags["sort-by"] || "PNL").toUpperCase();
  const limit = Number(flags.limit ?? 15);
  const data = await fetchTopWhales({ period, sortBy, limit });
  if (flags.json) {
    io.log(JSON.stringify({ ok: true, ...data }, null, 2));
    return;
  }
  io.log(`SHARP TOP WHALES · ${data.count} wallets (${data.timePeriod.toUpperCase()} by ${data.sortBy})\n`);
  if (!data.whales.length) {
    io.log("No leaderboard entries returned.");
    return;
  }
  for (const w of data.whales) {
    const sign = w.pnlUsd >= 0 ? "+" : "-";
    const pnlStr = `${sign}${usd(Math.abs(w.pnlUsd))}`;
    io.log(
      `#${String(w.rank).padStart(2)}  ${pnlStr.padStart(10)} PnL  Vol ${usd(w.volumeUsd).padStart(9)}  ${trunc(w.name, 22).padEnd(22)}  ${w.address}`
    );
  }
  io.log(`\nMirror any wallet: sharp-poly mirror <0xAddress>  |  Web: https://sharp.monis.dpdns.org/?tab=copy`);
}

async function cmdMirror(positionals, flags, io) {
  const address = String(positionals[0] || flags.address || flags.wallet || "").trim();
  if (!address) {
    throw new Error("Usage: sharp-poly mirror <0xWalletAddress> [--limit 20] [--sort CURRENT_VALUE|CASHPNL] [--json]");
  }
  const limit = Number(flags.limit ?? 20);
  const sortBy = String(flags.sort || flags["sort-by"] || "CURRENT_VALUE").toUpperCase();
  const includeRedeemable = Boolean(flags.all || flags["include-redeemable"]);
  const data = await fetchWalletPositions(address, { limit, sortBy, includeRedeemable });
  if (flags.json) {
    io.log(JSON.stringify({ ok: true, ...data }, null, 2));
    return;
  }
  const pnlSign = data.summary.totalUnrealizedPnlUsd >= 0 ? "+" : "-";
  io.log(
    `SHARP WALLET MIRROR · ${data.name} (${data.address})\n` +
      `Open Positions: ${data.summary.openPositions}  |  Open Value: ${usd(data.summary.totalValueUsd)}  |  Unrealized PnL: ${pnlSign}${usd(Math.abs(data.summary.totalUnrealizedPnlUsd))}\n`
  );
  if (!data.positions.length) {
    io.log("No active open positions found for this wallet.");
    return;
  }
  for (const p of data.positions) {
    const ps = p.cashPnl >= 0 ? "+" : "-";
    io.log(
      `[${trunc(p.outcome, 8).padEnd(8)}] Val ${usd(p.currentValueUsd).padStart(9)}  Avg ${p.avgPrice.toFixed(3)} -> ${p.curPrice.toFixed(3)}  PnL ${(ps + usd(Math.abs(p.cashPnl))).padStart(9)}  ${trunc(p.title, 48)}`
    );
    if (p.tokenId) {
      const safePx = Math.min(0.99, Math.max(0.01, Number(p.quickTrade.suggestedPrice || 0.5))).toFixed(2);
      io.log(`           Mirror CLI: sharp-poly trade --token ${p.tokenId} --side BUY --price ${safePx} --usd 25`);
    }
  }
}

async function cmdWhales(flags, io) {
  const minUsd = Number(flags["min-usd"] ?? 2500);
  const limit = Number(flags.limit ?? 15);
  const pages = Number(flags.pages ?? 2);
  const trades = await fetchRecentTrades({ pages });
  const whales = detectWhales(trades, { minUsd, limit });
  if (flags.json) {
    io.log(JSON.stringify({ ok: true, scanned: trades.length, count: whales.length, whales }, null, 2));
    return;
  }
  io.log(`SHARP WHALES · ${whales.length} prints >= ${usd(minUsd)} (scanned ${trades.length} trades)\n`);
  if (!whales.length) {
    io.log("No whale prints cleared the threshold in this window.");
    return;
  }
  for (const w of whales) {
    const wallet = w.wallet ? `${w.wallet.slice(0, 6)}…${w.wallet.slice(-4)}` : "anon";
    io.log(
      `${w.side.padEnd(4)} ${usd(w.notionalUsd).padStart(9)}  @${w.price.toFixed(3)}  ${ago(w.ts).padStart(4)}  ${wallet}  [${trunc(w.outcome, 12)}] ${trunc(w.title, 54)}`
    );
  }
}

async function cmdClusters(flags, io) {
  const minWallets = Number(flags["min-wallets"] ?? 3);
  const windowSeconds = Number(flags.window ?? 3600);
  const minTotalUsd = Number(flags["min-usd"] ?? 1000);
  const limit = Number(flags.limit ?? 10);
  const pages = Number(flags.pages ?? 3);
  const trades = await fetchRecentTrades({ pages });
  const clusters = detectClusters(trades, { minWallets, windowSeconds, minTotalUsd, limit });
  if (flags.json) {
    io.log(JSON.stringify({ ok: true, scanned: trades.length, count: clusters.length, clusters }, null, 2));
    return;
  }
  io.log(`SHARP CLUSTERS · ${clusters.length} convergences (>=${minWallets} wallets / ${windowSeconds}s)\n`);
  if (!clusters.length) {
    io.log("No multi-wallet convergence clusters detected in the current window.");
    return;
  }
  for (const c of clusters) {
    io.log(
      `${String(c.walletCount).padStart(2)}w  ${c.side.padEnd(4)} ${usd(c.totalUsd).padStart(9)}  @${c.avgPrice.toFixed(3)}  ${Math.round(c.windowSeconds / 60)}m  [${trunc(c.outcome, 12)}] ${trunc(c.title, 50)}`
    );
  }
}

async function cmdUma(flags, io) {
  const status = String(flags.status || "all").toLowerCase();
  const limit = Number(flags.limit ?? 15);
  const markets = await fetchUmaDisputes({ status, limit });
  if (flags.json) {
    io.log(JSON.stringify({ ok: true, count: markets.length, markets }, null, 2));
    return;
  }
  io.log(`UMA ORACLEWATCH · ${markets.length} active disputed/proposed markets\n`);
  if (!markets.length) {
    io.log("No active UMA disputes or proposals found.");
    return;
  }
  for (const m of markets) {
    io.log(
      `[${m.status.toUpperCase().padEnd(8)}] score=${String(m.disputeScore).padStart(2)}  YES=${(m.yesPrice * 100).toFixed(1)}%  spread=${m.challengeSpreadPct.toFixed(1)}%  vol=${usd(m.volumeUsd).padStart(8)}  ${trunc(m.question, 54)}`
    );
  }
}

async function cmdBook(positionals, flags, io) {
  const target = positionals[0] || flags.token || flags.slug || "";
  if (!target) throw new Error("Usage: sharp-poly book <tokenId|slug> [--outcome Yes] [--usd 100] [--prob 0.65]");
  const isNum = /^\d{1,90}$/.test(target);
  const resolved = await resolveAssetId({
    tokenId: isNum ? target : "",
    slug: isNum ? "" : target,
    outcome: String(flags.outcome || "Yes")
  });
  const book = await fetchJson(`${CLOB_API}/book?token_id=${encodeURIComponent(resolved.assetId)}`);
  const side = String(flags.side || "BUY").toUpperCase() === "SELL" ? "SELL" : "BUY";
  const usdAmt = Number(flags.usd ?? 100);
  const trueProb = flags.prob !== undefined ? Number(flags.prob) : null;
  const analysis = analyzeOrderbook(book, { side, usd: usdAmt, trueProb });
  if (flags.json) {
    io.log(JSON.stringify({ ok: true, market: resolved.market, ...analysis }, null, 2));
    return;
  }
  if (resolved.market?.question) io.log(`MARKET   ${resolved.market.question}`);
  io.log(`ASSET    ${analysis.assetId} (${analysis.marketVersion.toUpperCase()}${analysis.negRisk ? " NegRisk" : ""})`);
  io.log(`EXCHANGE ${analysis.domain.verifyingContract} (domain v${analysis.domain.version}, chain 137)`);
  io.log(
    `BOOK     bid=${analysis.bestBid ?? "—"}  ask=${analysis.bestAsk ?? "—"}  spread=${analysis.spread ?? "—"}  tick=${analysis.tickSize}  min=${analysis.minOrderSize}`
  );
  io.log(`DEPTH    bids=${usd(analysis.bidDepthUsd)}  asks=${usd(analysis.askDepthUsd)}`);
  const sim = analysis.simulation;
  io.log(
    `FILL     ${sim.side} ${usd(sim.requestedUsd)} -> ${sim.filledShares.toFixed(2)} shares @ VWAP ${sim.vwap ?? "—"} (slip ${sim.slippageBps ?? "—"} bps, est 15bps builder fee $${sim.estBuilderFeeUsd})`
  );
  if (analysis.ev) {
    io.log(
      `EV/KELLY prob=${(analysis.ev.trueProb * 100).toFixed(1)}%  edge=${analysis.ev.edgePct}%  ROI=${analysis.ev.expectedRoiPct}%  quarter-Kelly=${analysis.ev.quarterKellyPct}%`
    );
  }
}

async function cmdTrade(flags, io) {
  const prepared = await prepareClobV2Order({
    tokenId: flags.token || "",
    slug: flags.slug || "",
    outcome: String(flags.outcome || "Yes"),
    side: String(flags.side || "BUY").toUpperCase(),
    price: Number(flags.price),
    usd: flags.usd !== undefined ? Number(flags.usd) : null,
    shares: flags.shares !== undefined ? Number(flags.shares) : null,
    orderType: String(flags.type || "GTC").toUpperCase(),
    signatureType: Number(flags["sig-type"] ?? 0),
    maker: String(flags.maker || ""),
    builderCode: String(flags["builder-code"] || "")
  });

  if (!flags.execute) {
    const out = {
      ok: true,
      mode: "dry-run",
      hint: "Re-run with --execute and POLY_PRIVATE_KEY=<hex> in env to sign locally and submit to Polymarket CLOB V2.",
      ...prepared
    };
    if (flags.json) {
      io.log(JSON.stringify(out, null, 2));
    } else {
      io.log(`CLOB V2 DRY-RUN (${prepared.orderType} ${prepared.amounts.side})`);
      if (prepared.market?.question) io.log(`Market:       ${prepared.market.question}`);
      io.log(`Asset ID:     ${prepared.assetId} (${prepared.marketVersion.toUpperCase()})`);
      io.log(`Exchange:     ${prepared.domain.verifyingContract} (v${prepared.domain.version})`);
      io.log(`Order:        ${prepared.amounts.shares} shares @ ${prepared.amounts.price} ($${prepared.amounts.notionalUsd})`);
      io.log(`Builder Code: ${prepared.builder.builderCode} (active=${prepared.builder.builderCodeActive})`);
      io.log(`Builder Fee:  ${prepared.builder.feeBps} bps (~$${prepared.builder.estBuilderFeeUsd})`);
      io.log(`\nPass --execute with POLY_PRIVATE_KEY set locally to sign & submit.`);
    }
    return;
  }

  const pk = process.env.POLY_PRIVATE_KEY || "";
  if (!pk) {
    throw new Error("POLY_PRIVATE_KEY env var is required when --execute is passed (signed 100% locally).");
  }
  const execRes = await executeClobV2Order(prepared, pk);
  if (flags.json) {
    io.log(JSON.stringify({ ok: true, mode: "executed", ...execRes, builder: prepared.builder }, null, 2));
  } else {
    io.log(`CLOB V2 ORDER SUBMITTED`);
    io.log(`Signer:   ${execRes.signer}`);
    io.log(`Builder:  ${prepared.builder.builderCode}`);
    io.log(`Response: ${JSON.stringify(execRes.result)}`);
  }
}

async function cmdBuilder(flags, io) {
  const cfg = await fetchSharpBuilderConfig();
  if (flags.json) {
    io.log(JSON.stringify(cfg, null, 2));
    return;
  }
  io.log(`SHARP POLYMARKET BUILDER CONFIG`);
  io.log(`Protocol:       ${cfg.protocol} (chain ${cfg.chainId})`);
  io.log(`Builder Code:   ${cfg.builderCode} (active=${cfg.builderCodeActive})`);
  io.log(`Fee Schedule:   ${cfg.takerFeeBps} bps taker / ${cfg.makerFeeBps} bps maker`);
  io.log(`Relayer Signer: ${cfg.remoteRelayerSignerEnabled ? "enabled" : "disabled"}`);
  io.log(`Perps Builder:  ${cfg.perpsBuilderAddress}`);
  io.log(`V2 Exchange:    ${cfg.contracts?.v2?.verifyingContract}`);
}

export async function runCli(argv, io = console) {
  const { command, positionals, flags } = parseArgs(argv);
  if (flags.help || command === "help" || command === "--help") {
    io.log(HELP);
    return 0;
  }
  if (command === "mcp") {
    await runStdioMcpServer();
    return 0;
  }
  const runOnce = async () => {
    if (command === "whales") await cmdWhales(flags, io);
    else if (command === "top-whales" || command === "top") await cmdTopWhales(flags, io);
    else if (command === "mirror") await cmdMirror(positionals, flags, io);
    else if (command === "clusters") await cmdClusters(flags, io);
    else if (command === "uma") await cmdUma(flags, io);
    else if (command === "perps") await cmdPerps(positionals, flags, io);
    else if (command === "book") await cmdBook(positionals, flags, io);
    else if (command === "trade") await cmdTrade(flags, io);
    else if (command === "builder") await cmdBuilder(flags, io);
    else throw new Error(`Unknown command "${command}". Run "sharp-poly --help".`);
  };

  const watchSec = Number(flags.watch || 0);
  if (watchSec > 0 && ["whales", "top-whales", "top", "mirror", "clusters", "uma", "perps"].includes(command)) {
    while (true) {
      await runOnce();
      io.log(`\n--- refreshing in ${watchSec}s (Ctrl+C to stop) ---\n`);
      await new Promise((r) => setTimeout(r, Math.max(3, watchSec) * 1000));
    }
  } else {
    await runOnce();
  }
  return 0;
}
