#!/usr/bin/env node
import { runCli } from "../src/cli.mjs";

runCli(process.argv.slice(2)).catch((err) => {
  console.error(`sharp-poly error: ${err?.message || String(err)}`);
  process.exit(1);
});
