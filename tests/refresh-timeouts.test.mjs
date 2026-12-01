import assert from "node:assert/strict";

import { collectionShard } from "../src/data/collection-shard.ts";
import { defillamaProtocolMappings } from "../src/data/defillama-protocol-mappings.ts";
import { REFRESH_POLICY, SHARD_B_DEFILLAMA_INTERVAL_MS, SHARD_B_DEFILLAMA_SLICE_COUNT } from "../src/lib/refresh/config.ts";
import { STATEMENT_TIMEOUT_RETRY_DELAY_MS, retryOnStatementTimeout } from "../src/lib/metrics/run-calculation.ts";
import { GAP_REPAIR_SLOT_MINUTES, isGapRepairSlot, isProviderDue } from "../src/lib/refresh/orchestrator.ts";

const cases = [];
function test(name, run) { cases.push({ name, run }); }

const HOUR = 60 * 60 * 1000;
const timeout = () => new Error("Supabase read metric series inputs (rpc) failed: canceling statement due to statement timeout");

// ---- metrics reads ----
test("a read cancelled by the statement timeout is retried once, after a short pause", async () => {
  let calls = 0; const pauses = [];
  const result = await retryOnStatementTimeout(async () => { calls += 1; if (calls === 1) throw timeout(); return "rows"; }, async (ms) => { pauses.push(ms); });
  assert.equal(result, "rows");
  assert.equal(calls, 2);
  assert.deepEqual(pauses, [STATEMENT_TIMEOUT_RETRY_DELAY_MS]);
});

test("a second timeout is reported, not retried again", async () => {
  let calls = 0;
  await assert.rejects(retryOnStatementTimeout(async () => { calls += 1; throw timeout(); }, async () => {}), /statement timeout/);
  assert.equal(calls, 2);
});

test("other errors are not retried", async () => {
  let calls = 0;
  await assert.rejects(retryOnStatementTimeout(async () => { calls += 1; throw new Error("Supabase read failed: permission denied"); }, async () => {}), /permission denied/);
  assert.equal(calls, 1);
});

test("a successful read runs once and does not pause", async () => {
  let calls = 0; const pauses = [];
  assert.equal(await retryOnStatementTimeout(async () => { calls += 1; return 7; }, async (ms) => { pauses.push(ms); }), 7);
  assert.equal(calls, 1);
  assert.deepEqual(pauses, []);
});

// ---- shard B DeFiLlama slices ----
const shardB = defillamaProtocolMappings.filter((mapping) => collectionShard({ TOKEN_SHARD: "b" }).tokenIds.has(mapping.tokenId));
const slices = Array.from({ length: SHARD_B_DEFILLAMA_SLICE_COUNT }, (_, slice) => shardB.filter((_m, index) => index % SHARD_B_DEFILLAMA_SLICE_COUNT === slice));

test("every shard B protocol is still refreshed every 6 hours, the same interval as shard A", () => {
  assert.equal(SHARD_B_DEFILLAMA_SLICE_COUNT * SHARD_B_DEFILLAMA_INTERVAL_MS, 6 * HOUR);
  assert.equal(REFRESH_POLICY.defillama.intervalMs, 6 * HOUR);
});

test("slices cover all 65 shard B protocols exactly once", () => {
  assert.equal(shardB.length, 65);
  assert.equal(slices.flat().length, 65);
  assert.equal(new Set(slices.flat().map((mapping) => mapping.tokenId)).size, 65);
});

test("each slice fits the DeFiLlama budget at its pacing with room to spare", () => {
  // Three paced requests per protocol: measured about 7 s per protocol in production (155 s for 22 protocols).
  const largest = Math.max(...slices.map((slice) => slice.length));
  assert.equal(largest, 13);
  assert.ok(largest * 7_000 <= REFRESH_POLICY.defillama.timeoutMs * 0.65, `${largest} protocols ~ ${largest * 7} s against a ${REFRESH_POLICY.defillama.timeoutMs / 1000} s budget`);
});

test("a day divides into whole rotations, so the slot-to-slice order is the same every day", () => {
  assert.equal((24 * HOUR) % SHARD_B_DEFILLAMA_INTERVAL_MS, 0);
});

// ---- CoinGecko gap audits: once an hour ----
test("the gap-audit window is one CoinGecko interval wide at the start of each UTC hour", () => {
  assert.equal(GAP_REPAIR_SLOT_MINUTES, 20);
  assert.equal(isGapRepairSlot(new Date("2026-12-02T10:00:30Z")), true);
  assert.equal(isGapRepairSlot(new Date("2026-12-02T10:19:59Z")), true);
  assert.equal(isGapRepairSlot(new Date("2026-12-02T10:20:00Z")), false);
  assert.equal(isGapRepairSlot(new Date("2026-12-02T10:55:30Z")), false);
});

test("refreshes on the 5-minute scheduler land in the window exactly once an hour, wherever the cycle starts", () => {
  for (let offsetMinutes = 0; offsetMinutes < 60; offsetMinutes += 5) {
    // Simulate a day of 5-minute ticks, refreshing whenever CoinGecko is due.
    const start = Date.parse("2026-12-02T00:00:30Z") + offsetMinutes * 60_000;
    let last; const perHour = new Map();
    for (let t = start; t < start + 24 * 60 * 60_000; t += 5 * 60_000) {
      const now = new Date(t);
      if (!isProviderDue("coingecko", last, now)) continue;
      last = now.toISOString();
      if (isGapRepairSlot(now)) perHour.set(now.getUTCHours(), (perHour.get(now.getUTCHours()) ?? 0) + 1);
    }
    const counts = [...perHour.values()];
    assert.ok(perHour.size >= 23, `offset ${offsetMinutes}: audits in ${perHour.size} of 24 hours`);
    assert.ok(counts.every((n) => n === 1), `offset ${offsetMinutes}: at most one audit per hour (${counts.join(",")})`);
  }
});

let failures = 0;
for (const { name, run } of cases) {
  try { await run(); console.log(`PASS ${name}`); }
  catch (error) { failures += 1; console.error(`FAIL ${name}\n${error?.stack ?? error}`); }
}
if (failures > 0) process.exitCode = 1;
