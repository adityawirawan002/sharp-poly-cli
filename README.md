# sharp-poly-cli (`@moni73/sharp-poly-cli`)

Zero-dependency Polymarket CLOB V2 CLI & 11-tool MCP server for whale tracking, Polymarket Perps funding/OI (89 markets), wallet copy-trading, UMA OracleWatch disputes, and non-custodial order routing.

- **Live Web Terminal & Telegram Mini-App:** [sharp.monis.dpdns.org](https://sharp.monis.dpdns.org) (`https://sharp.monis.dpdns.org/tma`)
- **Remote Streamable HTTP MCP:** `https://sharp.monis.dpdns.org/mcp` (`/.well-known/mcp.json`)
- **Interactive GitHub Pages App:** [adityawirawan002.github.io/sharp-poly-cli](https://adityawirawan002.github.io/sharp-poly-cli/)
- **Official MCP Registry:** `io.github.adityawirawan002/sharp-polymarket`

## 1-Command Quickstart (`npx`)

```bash
# Scan live Polymarket whales, Perps funding (OPENAI-USD / Pre-IPO / GPU), or UMA disputes — no install required
npx -y @moni73/sharp-poly-cli whales --min-usd 5000 --limit 10
npx -y @moni73/sharp-poly-cli perps --symbol OPENAI-USD
npx -y @moni73/sharp-poly-cli mcp
```

## Claude Desktop / Cursor / Windsurf MCP Setup

Paste into `claude_desktop_config.json`, `.cursor/mcp.json`, or Windsurf MCP settings:

```json
{
  "mcpServers": {
    "sharp-polymarket": {
      "command": "npx",
      "args": ["-y", "@moni73/sharp-poly-cli", "mcp"]
    }
  }
}
```

Or connect directly to the zero-install remote Streamable HTTP endpoint:

```json
{
  "mcpServers": {
    "sharp-polymarket": {
      "type": "streamable-http",
      "url": "https://sharp.monis.dpdns.org/mcp"
    }
  }
}
```

## Capabilities

- **Live Whale Print Scanner** (`whales`) — scans Polymarket Data API v2 trades for high-notional prints with `--watch` live refresh and `--json` output.
- **Top Whales Leaderboard** (`top-whales`) — ranks the top weekly/daily/monthly profitable Polymarket whales with PnL, volume, and wallet addresses.
- **Live Wallet Mirror** (`mirror <0x...>`) — inspects any Polymarket wallet's open positions (market, outcome, tokenId, avg/live price, unrealized PnL) with 1-line CLOB V2 copy commands.
- **Multi-Wallet Convergence Detector** (`clusters`) — detects 3+ distinct wallets piling into the same outcome within a sliding window.
- **UMA OracleWatch Dispute Radar** (`uma`) — tracks live `disputed` and `proposed` Optimistic Oracle markets, dispute rounds, UMA bonds, and challenge-window spreads.
- **Polymarket Perps Funding & OI Radar** (`perps`) — scans all 89 live Polymarket Perpetuals markets across `pre_ipo` (OPENAI, ANTHROPIC, SPACEX, ANDURIL), `commodity`/GPU (H100, B300, GOLD), `equity`, `index`, and `crypto` with mark prices, USD open interest, Long/Short trader counts, 1h funding rates, annualized APRs, and crisp single-market lookup via `--symbol OPENAI-USD` linking to Sharp Perps SSR pages (`https://sharp.monis.dpdns.org/perps/<SYM>`) and cross-venue FundingRadar (`https://funding.monis.dpdns.org/funding/<BASE>`).
- **CLOB V2 Orderbook Depth, VWAP Slippage & EV/Kelly Calculator** (`book`) — walks real bids/asks for any USD size, computes slippage bps, and calculates edge & quarter-Kelly sizing when given `--prob`.
- **Non-Custodial CLOB V2 Order Router** (`trade`) — zero-dependency local Keccak-256 + secp256k1 EIP-712 `ClobAuth` & CLOB V2 `Order` signing (`Protocol V2` domain v3 + `CTF` / `NegRisk` domain v2). **Dry-run by default**; private keys (`POLY_PRIVATE_KEY`) never leave your machine.
- **Built-in Stdio MCP Server** (`mcp`) — zero-dependency JSON-RPC 2.0 Model Context Protocol server exposing all **11 Polymarket tools** (100% parity with `https://sharp.monis.dpdns.org/mcp` v2.4.0) for Claude Desktop, Cursor, Windsurf, and VS Code.

## All CLI Commands

```bash
# Run directly without installing
npx @moni73/sharp-poly-cli whales --min-usd 5000 --limit 10
npx @moni73/sharp-poly-cli top-whales --period week --limit 10
npx @moni73/sharp-poly-cli mirror 0xad5353afe30c2da57709e2704ef3ccdcf67eef24
npx @moni73/sharp-poly-cli clusters --min-wallets 3
npx @moni73/sharp-poly-cli uma --status disputed
npx @moni73/sharp-poly-cli perps --symbol OPENAI-USD
npx @moni73/sharp-poly-cli perps --category pre_ipo --sort apr --limit 10
npx @moni73/sharp-poly-cli book <tokenId-or-market-slug> --usd 250 --prob 0.62
npx @moni73/sharp-poly-cli builder
npx @moni73/sharp-poly-cli mcp
```

## Exposed MCP Tools (11 Total)

Full parity with remote `https://sharp.monis.dpdns.org/mcp` v2.4.0:
- `get_sharp_signals` — Free Sharp prediction-market preview feed (top 8 sharp-move & whale-cluster signals)
- `get_pro_signals` — Full Sharp Pro feed (up to 50 signals with full wallets & filters; requires Sharp Pro key)
- `get_uma_disputes` — Free OracleWatch UMA optimistic-oracle disputes & proposed resolutions feed
- `sharp_scan_whales` — Live Polymarket whale print scanner
- `sharp_top_whales` — Top profitable Polymarket whales leaderboard (day/week/month/all)
- `sharp_mirror_wallet` — Inspect any Polymarket 0x wallet's live open positions & mirror params
- `sharp_scan_clusters` — Multi-wallet convergence signals
- `sharp_scan_uma_disputes` — UMA Optimistic Oracle dispute radar
- `sharp_orderbook_sizing` — Live CLOB V2 orderbook depth, VWAP slippage & Quarter-Kelly sizing
- `sharp_build_clob_v2_order` — Unsigned EIP-712 CLOB V2 Order payload with Sharp's live builderCode (15/5 bps disclosure)
- `sharp_perps_funding` — Live Polymarket Perps funding rates, OI & L/S counts across 89 markets (Pre-IPO, GPU/commodity, equity, index, crypto)

Or install globally:

```bash
npm install -g @moni73/sharp-poly-cli
sharp-poly --help
```

## Non-Custodial CLOB V2 Trading

By default, `sharp-poly trade` runs in **safe dry-run mode** and prints the exact CLOB V2 order struct, exchange verifying contract, tick-precision amounts, and transparent builder fee estimate:

```bash
sharp-poly trade \
  --slug <market-slug> \
  --outcome Yes \
  --side BUY \
  --price 0.52 \
  --usd 25 \
  --type GTC
```

To sign locally and submit directly to `https://clob.polymarket.com/order`:

```bash
POLY_PRIVATE_KEY=0x... sharp-poly trade \
  --slug <market-slug> \
  --side BUY \
  --price 0.52 \
  --usd 25 \
  --type GTC \
  --execute
```

For Polymarket Proxy (`--sig-type 1`) or Safe (`--sig-type 2`) wallets, pass `--maker <polymarket_funder_address>`.

## Transparent Builder Attribution & Security

- **100% Non-Custodial:** All EIP-712 (`ClobAuth` + CLOB V2 `Order`) and L2 HMAC-SHA256 signatures are computed locally using zero third-party packages. No private key is ever transmitted over the network.
- **Transparent Builder Fee:** Orders routed through `sharp-poly-cli` dynamically attach Sharp's Polymarket CLOB V2 `bytes32` builder code (`15 bps` taker / `5 bps` maker) fetched from `https://sharp.monis.dpdns.org/api/builder/config`. You can inspect it anytime with `sharp-poly builder` or override it via `--builder-code 0x...`.

## License

MIT
