import assert from "node:assert/strict";
import { canonicalTokens } from "../src/data/canonical-tokens.ts";

process.env.SUPABASE_URL = "https://project-a.test";
process.env.SUPABASE_SECRET_KEY = "test-key-a";
process.env.SUPABASE_URL_B = "https://project-b.test";
process.env.SUPABASE_SECRET_KEY_B = "test-key-b";

const rows = (shard) => canonicalTokens.filter((token) => token.shard === shard)
  .map((token) => ({
    id: token.id, name: token.name, symbol: token.symbol, chain_id: token.chainId,
    contract_address: token.contractAddress, is_native: token.isNative, category: token.category,
    description: token.identityNote,
  }));

const seeded = { "project-a.test": rows("a"), "project-b.test": rows("b") };
const requested = [];
const originalFetch = globalThis.fetch;
let secondaryFailed = false;

globalThis.fetch = async (input) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (!seeded[url.hostname]) return Response.json([]);
  requested.push(url.hostname);
  if (url.hostname === "project-b.test" && secondaryFailed) {
    return Response.json({ code: "PGRST000", message: "Database unavailable" }, { status: 503 });
  }
  const records = seeded[url.hostname];
  if (url.pathname === "/rest/v1/tokens") {
    const id = url.searchParams.get("id")?.slice("eq.".length);
    return Response.json(id ? records.filter((record) => record.id === id) : records);
  }
  if (url.pathname === "/rest/v1/chains") {
    const chain = url.searchParams.get("id")?.slice("eq.".length);
    return Response.json(chain ? [{ id: chain, name: chain }] : []);
  }
  return Response.json([]);
};

try {
  const live = await import("../src/lib/data/live-data.ts");
  const dashboard = await live.getLiveDashboardData();
  assert.equal(dashboard.error, null);
  assert.equal(new Set(dashboard.tokens.map((token) => token.id)).size, 300);
  assert.ok(requested.includes("project-a.test") && requested.includes("project-b.test"));

  requested.length = 0;
  const tokenId = seeded["project-b.test"][0].id;
  const profile = await live.getLiveTokenProfile(tokenId);
  assert.equal(profile?.token.id, tokenId);
  assert.deepEqual([...new Set(requested)], ["project-b.test"]);

  secondaryFailed = true;
  const fallback = await import("../src/lib/data/live-data.ts?secondary-unavailable");
  const degraded = await fallback.getLiveDashboardData();
  assert.equal(degraded.error, null);
  assert.deepEqual(degraded.tokens.map((token) => token.id), seeded["project-a.test"].map((token) => token.id));
  console.log("PASS dashboard merges 300 tokens, routes profiles to shard B, and survives a shard B outage");
} finally {
  globalThis.fetch = originalFetch;
}
