import { canonicalTokens } from "./canonical-tokens.ts";
import type { TokenShard } from "./canonical-tokens.ts";

/** Resolve the collection universe once per job, including jobs driven by stored token IDs. */
export function collectionShard(env: Record<string, string | undefined> = process.env) {
  const configured = env.TOKEN_SHARD ?? process.env.TOKEN_SHARD ?? "a";
  if (configured !== "a" && configured !== "b") {
    throw new Error("TOKEN_SHARD must be a or b.");
  }
  const shard: TokenShard = configured;
  const tokens = canonicalTokens.filter((token) => token.shard === shard);
  const tokenIds = new Set(tokens.map((token) => token.id));
  return { shard, tokens, tokenIds };
}
