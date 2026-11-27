import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

function loadLocalEnvironment() {
  const envPath = resolve(process.cwd(), ".env.local");
  if (!existsSync(envPath)) return;
  for (const line of readFileSync(envPath, "utf8").split(/\r?\n/)) {
    const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!match || match[1] in process.env) continue;
    let value = match[2];
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    process.env[match[1]] = value;
  }
}

// Usage: pnpm backfill:coingecko [--tokens=bitcoin-btc,uniswap-uni] [--days=30] [--metrics=price_usd,market_cap_usd,volume_24h_usd] [--dry-run]
// Manual and bounded: one CoinGecko request per token before retries, paced like the live collector.
const args = process.argv.slice(2);
const tokensArg = args.find((arg) => arg.startsWith("--tokens="));
const tokenIds = tokensArg ? tokensArg.slice("--tokens=".length).split(",").map((value) => value.trim()).filter(Boolean) : undefined;
const dryRun = args.includes("--dry-run");
const daysArg = args.find((arg) => arg.startsWith("--days="));
const days = daysArg ? Number(daysArg.slice("--days=".length)) : 30;
const metricsArg = args.find((arg) => arg.startsWith("--metrics="));
const metrics = metricsArg ? metricsArg.slice("--metrics=".length).split(",").map((value) => value.trim()).filter(Boolean) : undefined;
if (!Number.isInteger(days) || days < 1 || days > 90) throw new Error("--days must be an integer from 1 to 90.");
const allowedMetrics = new Set(["price_usd", "market_cap_usd", "volume_24h_usd"]);
if (metrics && (metrics.length === 0 || metrics.some((metric) => !allowedMetrics.has(metric)))) throw new Error("--metrics contains an unsupported metric.");

loadLocalEnvironment();

try {
  const { createSupabaseAdminClient } = await import("../src/lib/supabase/admin.ts");
  const { runCoinGeckoBackfill, MAX_BACKFILL_TOKENS } = await import("../src/lib/providers/run-coingecko-backfill.ts");
  const { MIN_REQUEST_INTERVAL_MS } = await import("../src/lib/providers/coingecko.ts");
  const { collectionShard } = await import("../src/data/collection-shard.ts");
  const client = createSupabaseAdminClient();
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  // MAX_BACKFILL_TOKENS caps a single call; auto-chunk the full universe (or an explicit
  // --tokens list) into batches that size instead of requiring the caller to split it
  // manually. Sequential (not parallel), same pacing as the live collector.
  let allIds = tokenIds ?? collectionShard().tokens.map((token) => token.id);

  if (!tokenIds) {
    // Backfill the current production token universe. Do not use day-count
    // coverage as the skip condition: a token can have 91 calendar days
    // represented while still having large intraday gaps in the current
    // 30-day granular window.
    const { data: productionTokens, error } = await client
      .from("tokens")
      .select("id");

    if (error) throw new Error("Supabase production token-universe lookup failed: " + error.message);

    const productionIds = new Set((productionTokens ?? []).map((row) => row.id));
    allIds = allIds.filter((id) => productionIds.has(id));

    console.log("Production token universe: " + allIds.length + " token(s).");
    console.log(`Backfill mode: fill missing genuine CoinGecko observations in the rolling ${days}-day granular window; existing timestamps are skipped.`);
  }

  const batches = [];
  for (let i = 0; i < allIds.length; i += MAX_BACKFILL_TOKENS) batches.push(allIds.slice(i, i + MAX_BACKFILL_TOKENS));

  const allResults = [];
  let totalRequests = 0;
  for (const [index, batch] of batches.entries()) {
    // runCoinGeckoBackfill's own pacing counter resets to 0 on each call, so its first
    // request wouldn't otherwise wait -- without this, back-to-back batches could fire
    // two requests less than MIN_REQUEST_INTERVAL_MS apart at the boundary.
    if (index > 0) await sleep(MIN_REQUEST_INTERVAL_MS);
    if (batches.length > 1) console.log(`-- Batch ${index + 1}/${batches.length} (${batch.length} tokens) --`);
    const summary = await runCoinGeckoBackfill(client, { tokenIds: batch, dryRun, days, metrics, log: (line) => console.log(line) });
    allResults.push(...summary.results);
    totalRequests += summary.requests;
    if (summary.stoppedEarly) {
      console.log(`${summary.stoppedEarly} Stopping remaining batches.`);
      break;
    }
  }

  const count = (status) => allResults.filter((result) => result.status === status).length;
  const added = allResults.reduce((sum, result) => sum + result.newObservations, 0);
  console.log(`CoinGecko backfill ${dryRun ? "(dry run, nothing written) " : ""}completed: ${totalRequests} request(s).`);
  console.log(`Tokens backfilled: ${count("backfilled")}; already up to date: ${count("up_to_date")}; failed: ${count("failed")}; skipped: ${count("skipped")}.`);
  console.log(`${dryRun ? "Observations that would be added" : "New historical observations stored"}: ${added}.`);
  if (count("failed") > 0) process.exitCode = 1;
} catch (error) {
  const message = error instanceof Error ? error.message : "Unknown backfill error.";
  console.error(`CoinGecko backfill did not run: ${message}`);
  process.exitCode = 1;
}
