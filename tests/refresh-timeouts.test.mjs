import assert from "node:assert/strict";

import { collectionShard } from "../src/data/collection-shard.ts";
import { defillamaProtocolMappings } from "../src/data/defillama-protocol-mappings.ts";
import { REFRESH_POLICY, SHARD_B_DEFILLAMA_INTERVAL_MS, SHARD_B_DEFILLAMA_SLICE_COUNT } from "../src/lib/refresh/config.ts";
import { STATEMENT_TIMEOUT_RETRY_DELAY_MS, retryOnStatementTimeout } from "../src/lib/metrics/run-calculation.ts";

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

let failures = 0;
for (const { name, run } of cases) {
  try { await run(); console.log(`PASS ${name}`); }
  catch (error) { failures += 1; console.error(`FAIL ${name}\n${error?.stack ?? error}`); }
}
if (failures > 0) process.exitCode = 1;
