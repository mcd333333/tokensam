import "server-only";

import { createClient } from "@supabase/supabase-js";
import { shardBTokens } from "../../data/shard-b-tokens.ts";

const shardBTokenIds = new Set(shardBTokens.map((token) => token.id));

export function isShardBToken(tokenId: string): boolean {
  return shardBTokenIds.has(tokenId);
}

/** Create a privileged Supabase client for server-side jobs and route handlers. */
export function createSupabaseAdminClient() {
  const supabaseUrl = process.env.SUPABASE_URL?.trim();
  const secretKey = process.env.SUPABASE_SECRET_KEY?.trim();

  if (!supabaseUrl || !secretKey) {
    throw new Error(
      "Supabase is not configured. Set SUPABASE_URL and SUPABASE_SECRET_KEY in the server environment.",
    );
  }

  return createAdminClient(supabaseUrl, secretKey);
}

export function createShardBAdminClient(signal?: AbortSignal) {
  const url = process.env.SUPABASE_URL_B?.trim();
  const key = process.env.SUPABASE_SECRET_KEY_B?.trim();
  if (!url || !key) return null;
  return createAdminClient(url, key, signal);
}

export function clientForToken(tokenId: string) {
  if (!isShardBToken(tokenId)) return createSupabaseAdminClient();
  const client = createShardBAdminClient();
  if (!client) throw new Error("Supabase shard B is not configured.");
  return client;
}

function createAdminClient(supabaseUrl: string, secretKey: string, signal?: AbortSignal) {
  const scopedFetch: typeof fetch = (input, init) => fetch(input, {
    ...init,
    signal: init?.signal && signal ? AbortSignal.any([init.signal, signal]) : signal ?? init?.signal,
  });

  return createClient(supabaseUrl, secretKey, {
    global: signal ? { fetch: scopedFetch } : undefined,
    auth: {
      autoRefreshToken: false,
      detectSessionInUrl: false,
      persistSession: false,
    },
  });
}
