import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { canonicalTokens } from "../src/data/canonical-tokens.ts";
import { shardBTokens } from "../src/data/shard-b-tokens.ts";
import { binanceSymbols } from "../src/data/binance-symbols.ts";
import { coinbaseProducts } from "../src/data/coinbase-token-mappings.ts";
import { coingeckoTokenIds } from "../src/data/coingecko-token-mappings.ts";
import { defillamaProtocolMappings } from "../src/data/defillama-protocol-mappings.ts";
import { dexPoolAssets } from "../src/data/onchain-identity.ts";
import { DefiLlamaFundamentalsProvider } from "../src/lib/providers/defillama.ts";
import { collectionShard } from "../src/data/collection-shard.ts";

const a = collectionShard({ TOKEN_SHARD: "a" });
const b = collectionShard({ TOKEN_SHARD: "b" });

// Pin the exact active production universe at the time of the shard rollout.
assert.equal(a.tokens.length, 154);
assert.equal(
  createHash("sha256").update([...a.tokenIds].sort().join("\n")).digest("hex"),
  "425a2762e15325959de85cbc7dc3de5cf03202ce828f7cc674ac0745606148c2",
);
assert.equal(b.tokens.length, 146);
assert.deepEqual([...b.tokenIds].sort(), shardBTokens.map((token) => token.id).sort());
assert.equal(b.tokens.filter((token) => binanceSymbols[token.id]).length, 102);
assert.equal(b.tokens.filter((token) => coinbaseProducts[token.id]).length, 93);
assert.ok(b.tokens.every((token) => binanceSymbols[token.id] || coinbaseProducts[token.id]));
assert.equal(new Set(b.tokens.map((token) => coingeckoTokenIds[token.id])).size, 146);
assert.equal(defillamaProtocolMappings.filter((mapping) => b.tokenIds.has(mapping.tokenId)).length, 65);
assert.equal(dexPoolAssets.filter((asset) => b.tokenIds.has(asset.tokenId)).length, 52);
assert.ok(b.tokens.every((token) => token.shard === "b"));
assert.equal(new Set([...a.tokenIds, ...b.tokenIds]).size, canonicalTokens.length);
assert.throws(() => collectionShard({ TOKEN_SHARD: "unknown" }), /TOKEN_SHARD must be a or b/);
console.log("PASS collection shards preserve the production universe and have disjoint token IDs");

const provider = new DefiLlamaFundamentalsProvider({
  baseUrl: "https://defillama.test",
  writtenPermissionReference: "test",
  allowMissingCurrentMetrics: true,
  sleep: async () => {},
  fetchImpl: async (url) => {
    if (url.pathname.endsWith("/fees-only")) {
      if (url.pathname.startsWith("/tvl/")) return new Response("");
      return Response.json({ defillamaId: "2", total24h: 42 });
    }
    if (url.pathname.startsWith("/tvl/")) return Response.json(123);
    return new Response("Fees for example not found, please visit /overview/fees to see available protocols", { status: 400 });
  },
});
const [snapshot, feesOnly] = await provider.fetchSnapshots([
  { tokenId: "example", chainId: "ethereum", externalAssetId: "example", recordId: "1" },
  { tokenId: "fees-only", chainId: "ethereum", externalAssetId: "fees-only", recordId: "2" },
]);
assert.deepEqual(snapshot.observations.map(({ metricId, status, value }) => [metricId, status, value]), [
  ["tvl_usd", "available", 123], ["fees_24h_usd", "unavailable", null], ["revenue_24h_usd", "unavailable", null],
]);
assert.deepEqual(feesOnly.observations.map(({ metricId, status, value }) => [metricId, status, value]), [
  ["tvl_usd", "unavailable", null], ["fees_24h_usd", "available", 42], ["revenue_24h_usd", "available", 42],
]);
assert.deepEqual(provider.lastFetchFailures, []);
console.log("PASS shard B retains current metrics when DeFiLlama reports a missing field");
