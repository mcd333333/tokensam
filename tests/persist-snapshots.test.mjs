import assert from "node:assert/strict";

import { SQL_TOKEN_FILTER_MAX_TOKENS, persistProviderSnapshots } from "../src/lib/providers/persist-snapshots.ts";
import { createFakeSupabase } from "./support/fake-supabase.mjs";

const cases = [];
function test(name, run) { cases.push({ name, run }); }

const NOW = new Date("2026-09-28T17:45:00.000Z");
const observedAt = (offsetMinutes) => new Date(NOW.getTime() - offsetMinutes * 60_000).toISOString();

function snapshot(tokenId, priceObservedAt) {
  return {
    providerId: "coingecko",
    endpointLabel: "GET /coins/markets",
    asset: { tokenId, chainId: "ethereum", externalAssetId: tokenId },
    observedAt: priceObservedAt,
    collectedAt: NOW.toISOString(),
    rawPayload: { id: tokenId },
    observations: [{
      tokenId, chainId: "ethereum", metricId: "price_usd", value: 1, status: "available",
      observedAt: priceObservedAt, collectedAt: NOW.toISOString(), windowDays: null,
      scope: "token", sourceField: "current_price", note: null,
    }],
  };
}

function existingRow(id, tokenId, metricId, observedAtIso) {
  return {
    id, token_id: tokenId, chain_id: "ethereum", metric_id: metricId, provider_id: "coingecko",
    value: 1, status: "available", observed_at: observedAtIso, collected_at: observedAtIso,
    window_days: null, source_field: "current_price", note: null,
  };
}

test("persistRawRecords: false stores observations but writes no raw_provider_records", async () => {
  // Binance opts out (see run-binance-collection.ts): its ticker payload holds nothing the
  // observations do not, and at 180 tokens per run the rows dominated a 500 MB plan.
  const db = createFakeSupabase({ seed: {} });
  const result = await persistProviderSnapshots(
    db.client, [snapshot("bitcoin", observedAt(1))], undefined, undefined, { persistRawRecords: false },
  );

  assert.equal(result.rawRecords, 0, "the reported count must not claim rows it did not write");
  assert.equal(db.rows("raw_provider_records").length, 0, "no raw rows may be written");
  const observations = db.rows("token_metric_observations");
  assert.equal(observations.length, 1, "observations are still persisted");
  assert.equal(observations[0].raw_record_id, null, "the FK is left null, not dangling");
  assert.equal(Number(observations[0].value), 1);
});

test("raw records are still written by default, so other providers are unaffected", async () => {
  const db = createFakeSupabase({ seed: {} });
  const result = await persistProviderSnapshots(db.client, [snapshot("bitcoin", observedAt(1))]);

  assert.equal(result.rawRecords, 1);
  assert.equal(db.rows("raw_provider_records").length, 1);
  assert.equal(db.rows("token_metric_observations")[0].raw_record_id, db.rows("raw_provider_records")[0].id);
});

test("existingKeysLookup keyset pagination: dedup is exact across more than one page of pre-existing rows", async () => {
  // 1500 pre-existing rows across 1500 distinct tokens, all inside the observed_at window this
  // run's snapshots fall in — forces the existingKeys loop through 2 pages (limit 1000/page).
  const existingRows = Array.from({ length: 1500 }, (_, index) => existingRow(index + 1, `padding-token-${index}`, "price_usd", observedAt(30)));

  // Two real snapshots: one duplicates an existing token+metric+observedAt+window key exactly
  // (must be excluded from the insert), the other is genuinely new (must be inserted).
  const duplicateTokenId = "padding-token-0";
  const duplicateObservedAt = existingRows[0].observed_at;
  const newTokenId = "brand-new-token";

  const db = createFakeSupabase({ seed: { token_metric_observations: existingRows } });
  const result = await persistProviderSnapshots(db.client, [
    snapshot(duplicateTokenId, duplicateObservedAt),
    snapshot(newTokenId, observedAt(30)),
  ]);

  assert.equal(result.observations, 1, "the duplicate observation is excluded; only the new one is inserted");
  const inserted = db.rows("token_metric_observations").filter((row) => row.token_id === newTokenId);
  assert.equal(inserted.length, 1);
  assert.equal(db.rows("token_metric_observations").filter((row) => row.token_id === duplicateTokenId).length, 1,
    "the pre-existing duplicate row is untouched, not doubled");
  assert.equal(db.rows("token_metric_observations").length, existingRows.length + 1);
});

test("existingKeysLookup keyset pagination: every pre-existing row is visited exactly once (no gaps, no repeats)", async () => {
  // Enough rows to require 3 pages (limit 1000/page); every one of them should be treated as
  // "existing" for its own token, so none of the corresponding new snapshots get inserted.
  const existingRows = Array.from({ length: 2500 }, (_, index) => existingRow(index + 1, `token-${index}`, "price_usd", observedAt(10)));
  const db = createFakeSupabase({ seed: { token_metric_observations: existingRows } });

  const snapshots = existingRows.map((row) => snapshot(row.token_id, row.observed_at));
  const result = await persistProviderSnapshots(db.client, snapshots);

  assert.equal(result.observations, 0, "every snapshot duplicates an existing row across all 3 keyset pages");
  assert.equal(db.rows("token_metric_observations").length, existingRows.length, "nothing new was inserted");
});

test("existingKeysLookup: token filtering now happens in JS (not SQL), but dedup keys still partition correctly by token_id", async () => {
  // 1200 pre-existing rows belong to OTHER tokens this run never mentions (same provider/window,
  // so the DB-side query still returns them now that `.in('token_id', ...)` was dropped from SQL
  // in favor of a Set check in JS) plus one genuine duplicate for a token this run DOES touch.
  // Total matching rows (1201) still forces 2 keyset pages, exercising pagination across a mix of
  // in-scope and out-of-scope tokens.
  const foreignRows = Array.from({ length: 1200 }, (_, index) => existingRow(index + 1, `unrelated-token-${index}`, "price_usd", observedAt(20)));
  const ourExistingRow = existingRow(1201, "our-token-a", "price_usd", observedAt(20));
  const db = createFakeSupabase({ seed: { token_metric_observations: [...foreignRows, ourExistingRow] } });

  const result = await persistProviderSnapshots(db.client, [
    snapshot("our-token-a", ourExistingRow.observed_at), // duplicates ourExistingRow: must be excluded
    snapshot("our-token-b", observedAt(20)), // genuinely new: must be inserted
  ]);

  assert.equal(result.observations, 1, "only the genuinely new token's observation is inserted");
  assert.equal(db.rows("token_metric_observations").filter((row) => row.token_id === "our-token-a").length, 1,
    "the existing row for our-token-a is not duplicated, even though unrelated tokens' rows share its provider/observed_at window");
  assert.equal(db.rows("token_metric_observations").filter((row) => row.token_id === "our-token-b").length, 1,
    "our-token-b is inserted: unrelated tokens' rows never suppress a different token's genuinely new observation");
  assert.equal(db.rows("token_metric_observations").filter((row) => row.token_id.startsWith("unrelated-token-")).length, 1200,
    "unrelated tokens' pre-existing rows are read but never written to or duplicated");
});

test("a small batch asks the database only for its own tokens, so another token's rows in a wide time range are never fetched", async () => {
  // DexPaprika saves 6 tokens at a time and its rows carry old timestamps, so the observed_at window spans years. With only the
  // provider filter, all 2,500 rows of other tokens came back (3 pages); with the token filter only this batch's rows do.
  const foreign = Array.from({ length: 2500 }, (_, index) => existingRow(index + 1, `other-token-${index}`, "price_usd", observedAt(30)));
  const ours = existingRow(2501, "our-token", "price_usd", observedAt(30));
  const db = createFakeSupabase({ seed: { token_metric_observations: [...foreign, ours] } });
  const wide = snapshot("our-token", observedAt(30)); // same key as `ours`: a duplicate
  wide.observations.push({ ...wide.observations[0], metricId: "dex_price_low_24h_usd", observedAt: "2024-05-15T10:54:26.000Z" });
  const result = await persistProviderSnapshots(db.client, [wide]);
  const selects = db.calls.filter((call) => call.table === "token_metric_observations" && call.op === "select").length;
  assert.equal(selects, 1, "one page, not three");
  assert.equal(result.observations, 1, "the duplicate price row is skipped; the old-timestamp row is new and inserted");
  assert.equal(db.rows("token_metric_observations").filter((row) => row.token_id === "our-token").length, 2);
});

test("a batch of many tokens is not filtered by token in SQL (the full-universe CoinGecko save)", async () => {
  assert.equal(SQL_TOKEN_FILTER_MAX_TOKENS, 25);
  const tokens = Array.from({ length: SQL_TOKEN_FILTER_MAX_TOKENS + 1 }, (_, index) => `batch-token-${index}`);
  const foreign = Array.from({ length: 1500 }, (_, index) => existingRow(index + 1, `other-token-${index}`, "price_usd", observedAt(40)));
  const db = createFakeSupabase({ seed: { token_metric_observations: foreign } });
  await persistProviderSnapshots(db.client, tokens.map((token) => snapshot(token, observedAt(40))));
  const selects = db.calls.filter((call) => call.table === "token_metric_observations" && call.op === "select").length;
  assert.ok(selects >= 2, `unfiltered: the other tokens' 1,500 rows take at least 2 pages (${selects})`);
});

let failures = 0;
for (const { name, run } of cases) {
  try {
    await run();
    console.log(`PASS ${name}`);
  } catch (error) {
    failures += 1;
    console.error(`FAIL ${name}: ${error instanceof Error ? error.stack : "unknown error"}`);
  }
}
console.log(`${cases.length - failures}/${cases.length} persist-snapshots checks passed.`);
if (failures > 0) process.exitCode = 1;
