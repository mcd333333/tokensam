import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { canonicalTokens } from "../src/data/canonical-tokens.ts";
import { collectionShard } from "../src/data/collection-shard.ts";

const a = collectionShard({ TOKEN_SHARD: "a" });
const b = collectionShard({ TOKEN_SHARD: "b" });

// Pin the exact active production universe at the time of the shard rollout.
assert.equal(a.tokens.length, 154);
assert.equal(
  createHash("sha256").update([...a.tokenIds].sort().join("\n")).digest("hex"),
  "425a2762e15325959de85cbc7dc3de5cf03202ce828f7cc674ac0745606148c2",
);
assert.equal(b.tokens.length, 0);
assert.ok(b.tokens.every((token) => token.shard === "b"));
assert.equal(new Set([...a.tokenIds, ...b.tokenIds]).size, canonicalTokens.length);
assert.throws(() => collectionShard({ TOKEN_SHARD: "unknown" }), /TOKEN_SHARD must be a or b/);
console.log("PASS collection shards preserve the production universe and have disjoint token IDs");
