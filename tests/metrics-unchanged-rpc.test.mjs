import assert from "node:assert/strict";

import { splitUnchangedRows } from "../src/lib/metrics/run-calculation.ts";

const cases = [];
function test(name, run) { cases.push({ name, run }); }

const key = (row) => `${row.token_id}|${row.chain_id}|${row.metric_id}`;
const calc = (token, metric, fingerprint = "fp-a", version = "v1") => ({ token_id: token, chain_id: "ethereum", metric_id: metric, input_fingerprint: fingerprint, calculation_version: version });

/** Stored rows plus a client that answers calculated_metric_unchanged the way the SQL function does, counting what it sends. */
function fakeDatabase(stored, { rpc = "ok" } = {}) {
  const log = { rpcCalls: 0, tableReads: 0, uploaded: 0 };
  const byKey = new Map(stored.map((row) => [key(row), row]));
  const client = {
    rpc: async (name, args) => {
      assert.equal(name, "calculated_metric_unchanged");
      log.rpcCalls += 1; log.uploaded = args.p_rows.length;
      if (rpc === "missing") return { data: null, error: { code: "PGRST202", message: "Could not find the function" } };
      if (rpc === "throws") throw new Error("network down");
      if (rpc === "garbage") return { data: { ords: [1, 2], ids: [5] }, error: null };
      const ords = []; const ids = [];
      args.p_rows.forEach((row, i) => {
        const s = byKey.get(key(row));
        if (s && s.input_fingerprint === row.input_fingerprint && s.calculation_version === row.calculation_version) { ords.push(i + 1); ids.push(s.id); }
      });
      return { data: { ords, ids }, error: null };
    },
    from: (table) => {
      assert.equal(table, "calculated_metric_observations");
      return { select: () => ({ order: () => ({ range: async (from, to) => { log.tableReads += 1; return { data: stored.slice(from, to + 1), error: null }; } }) }) };
    },
  };
  return { client, log };
}

const stored = [
  { id: 11, ...calc("a", "m1") },
  { id: 12, ...calc("a", "m2") },
  { id: 13, ...calc("b", "m1", "fp-old") },
  { id: 14, ...calc("b", "m2", "fp-a", "v0") },
];
const fresh = [calc("a", "m1"), calc("a", "m2"), calc("b", "m1"), calc("b", "m2"), calc("c", "m1")];

test("rows whose fingerprint and version match are unchanged; a new fingerprint, version or row is changed", async () => {
  const { client, log } = fakeDatabase(stored);
  const result = await splitUnchangedRows(client, fresh);
  assert.deepEqual(result.unchangedIds, [11, 12]);
  assert.deepEqual(result.unchangedRows.map(key), ["a|ethereum|m1", "a|ethereum|m2"]);
  assert.deepEqual(result.changed.map(key), ["b|ethereum|m1", "b|ethereum|m2", "c|ethereum|m1"]);
  assert.equal(log.rpcCalls, 1);
  assert.equal(log.tableReads, 0, "the stored fingerprints are not read back");
});

test("the server comparison gives the same split as reading the fingerprints, for every kind of row", async () => {
  const viaServer = await splitUnchangedRows(fakeDatabase(stored).client, fresh);
  const viaRead = await splitUnchangedRows(fakeDatabase(stored, { rpc: "missing" }).client, fresh);
  assert.deepEqual(viaServer.unchangedIds, viaRead.unchangedIds);
  assert.deepEqual(viaServer.changed.map(key), viaRead.changed.map(key));
  assert.deepEqual(viaServer.unchangedRows.map(key), viaRead.unchangedRows.map(key));
});

test("when the function does not exist (a database not migrated yet) the fingerprints are read as before", async () => {
  const { client, log } = fakeDatabase(stored, { rpc: "missing" });
  const result = await splitUnchangedRows(client, fresh);
  assert.deepEqual(result.unchangedIds, [11, 12]);
  assert.equal(log.rpcCalls, 1);
  assert.equal(log.tableReads, 1);
});

test("a network error or a malformed answer also falls back, never misclassifies rows as unchanged", async () => {
  for (const rpc of ["throws", "garbage"]) {
    const { client } = fakeDatabase(stored, { rpc });
    const result = await splitUnchangedRows(client, fresh);
    assert.deepEqual(result.unchangedIds, [11, 12], rpc);
    assert.deepEqual(result.changed.map(key), ["b|ethereum|m1", "b|ethereum|m2", "c|ethereum|m1"], rpc);
  }
});

test("with nothing stored every row is changed, and an empty list is handled", async () => {
  const empty = await splitUnchangedRows(fakeDatabase([]).client, fresh);
  assert.equal(empty.unchangedIds.length, 0);
  assert.equal(empty.changed.length, fresh.length);
  const none = await splitUnchangedRows(fakeDatabase(stored).client, []);
  assert.deepEqual([none.changed, none.unchangedIds], [[], []]);
});

test("a position outside the list makes the answer untrusted and triggers the fallback", async () => {
  const { client, log } = fakeDatabase(stored);
  const original = client.rpc;
  client.rpc = async (name, args) => { await original(name, args); return { data: { ords: [99], ids: [11] }, error: null }; };
  const result = await splitUnchangedRows(client, fresh);
  assert.equal(log.tableReads, 1, "fell back to reading the fingerprints");
  assert.deepEqual(result.unchangedIds, [11, 12]);
});

test("the migration is read-only for the public API roles and gives service_role execute", async () => {
  const { readFileSync } = await import("node:fs");
  const sql = readFileSync(new URL("../supabase/migrations/20261211090000_calculated_metric_unchanged_rpc.sql", import.meta.url), "utf8");
  assert.match(sql, /revoke execute on function public\.calculated_metric_unchanged\(jsonb\) from public, anon, authenticated;/);
  assert.match(sql, /grant execute on function public\.calculated_metric_unchanged\(jsonb\) to service_role;/);
  assert.match(sql, /\bstable\b/, "declared stable (it only reads)");
  assert.doesNotMatch(sql, /\b(insert|update|delete)\b\s+(into|from)?\s*public\./i);
});

let failures = 0;
for (const { name, run } of cases) {
  try { await run(); console.log(`PASS ${name}`); }
  catch (error) { failures += 1; console.error(`FAIL ${name}\n${error?.stack ?? error}`); }
}
if (failures > 0) process.exitCode = 1;
