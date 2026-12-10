import { collectionShard } from "../../data/collection-shard.ts";
import { CALCULATED_METRICS, calculateAllMetrics, type CalculatedMetricRow, type ObservationInput, type TokenInput } from "./engine.ts";
import { LATEST_READ_WINDOW_MS, mergeById, readPages } from "../data/observation-reads.ts";
import { COINGECKO_MARKETS_ENDPOINT, reportedFdvFromRecords, type MarketFieldRecord } from "../data/token-logos.ts";
import type { EngineExternalInputs } from "./engine.ts";
import { recordApproxRead } from "../monitoring/quota-tracker.ts";

type SupabaseAdminClient = ReturnType<typeof import("../supabase/admin").createSupabaseAdminClient>;

const PAGE_SIZE = 1000;
// The engine compares these series over time (latest vs previous / aligned
// windows); every other input only needs its latest observation. Observation
// history is append-only and grows with each automated refresh, so reads are
// bounded: latest row per metric plus a recent window for the series below.
export const SERIES_INPUTS = [
  { providerId: "coingecko", metricId: "price_usd" },
  { providerId: "coingecko", metricId: "market_cap_usd" },
  { providerId: "defillama", metricId: "tvl_usd" },
  { providerId: "defillama", metricId: "revenue_24h_usd" },
  { providerId: "defillama", metricId: "fees_24h_usd" },
];
/**
 * Every (provider, metric) pair the engine reads as a latest value (engine.ts: chooseLatest/series).
 * Reading only these, instead of the latest row for every provider and metric, cut the per-run
 * download by about two thirds: the rest (CoinGecko supply and change percentages, DexPaprika
 * price changes/volumes/transactions, DeFiLlama Coins prices) is never consumed by the engine,
 * and several of those rows carry ~400-character notes. tests/refresh.test.mjs asserts that
 * filtering to this list leaves the engine's output unchanged.
 */
export const LATEST_INPUTS = [
  { providerId: "coingecko", metricId: "price_usd" },
  { providerId: "coingecko", metricId: "market_cap_usd" },
  { providerId: "coingecko", metricId: "volume_24h_usd" },
  { providerId: "defillama", metricId: "tvl_usd" },
  { providerId: "defillama", metricId: "revenue_24h_usd" },
  { providerId: "defillama", metricId: "fees_24h_usd" },
  { providerId: "dexpaprika", metricId: "volume_24h_usd" },
  { providerId: "dexpaprika", metricId: "sells_24h_count" },
  { providerId: "dexpaprika", metricId: "buys_24h_count" },
  { providerId: "dexpaprika", metricId: "liquidity_usd" },
  { providerId: "dexpaprika", metricId: "dex_pool_count" },
];

/**
 * The engine never actually looks back this far: growthCalculation (engine.ts) only
 * ever compares the two most recent distinct observations, and the cross-provider
 * divergence/cross-change calculations only look for a point ~24h earlier, within a 6h
 * tolerance (CROSS_CHANGE_HORIZON_HOURS/CROSS_CHANGE_TOLERANCE_HOURS) -- a 30-hour
 * requirement at most. 14 days was over 11x more than that for every one of the 238
 * canonical tokens x 5 series on every metrics run (which runs roughly as often as
 * CoinGecko's own 15-minute refresh cadence), and was the single largest contributor to
 * this project's Supabase egress: ~18.7MB average per recorded read in production
 * (2026-10-07), almost entirely this one unbounded-relative-to-need window. 3 days
 * keeps a comfortable margin above the real 30-hour requirement (a missed run, a
 * weekend DeFiLlama collection drift) without reading 4x more than that margin needs.
 */
export const SERIES_LOOKBACK_DAYS = 3;

function throwOnError(error: { message: string } | null, action: string): void {
  if (error) throw new Error(`Supabase ${action} failed: ${error.message}`);
}

/** Stored DexPaprika pool lists and CoinGecko's reported FDV, the engine's two inputs outside token_metric_observations. */
async function readEngineExternalInputs(client: SupabaseAdminClient, tokenIds: string[]): Promise<EngineExternalInputs> {
  const external: EngineExternalInputs = { pools: {}, fdv: {} };
  const poolsResult = await client.from("token_dex_pools").select("token_id,pools_at,top:pools->0").not("pools_at", "is", null);
  throwOnError(poolsResult.error, "read stored DEX pools");
  // Only the most liquid pool (index 0) is read: the full list is up to ~35 KB per token and this runs every metrics pass.
  for (const row of (poolsResult.data ?? []) as { token_id: string; pools_at: string; top: unknown }[]) {
    if (!row.top || typeof row.top !== "object") continue;
    external.pools![row.token_id] = {
      poolsAt: row.pools_at,
      pools: [row.top as Record<string, unknown>].filter((pool) => typeof pool?.pairAddress === "string").map((pool) => ({
        pairAddress: pool.pairAddress as string,
        dexId: typeof pool.dexId === "string" ? pool.dexId : null,
        liquidityUsd: typeof pool.liquidityUsd === "number" ? pool.liquidityUsd : null,
        volume24hUsd: typeof pool.volume24hUsd === "number" ? pool.volume24hUsd : null,
      })),
    };
  }
  const fdvResult = await client.from("raw_provider_records")
    .select("token_id,collected_at,endpoint_label,payload_id:payload->>id,fdv:payload->fully_diluted_valuation,price:payload->current_price")
    .eq("provider_id", "coingecko").eq("endpoint_label", COINGECKO_MARKETS_ENDPOINT)
    .in("token_id", tokenIds).is("excluded_reason", null)
    .order("collected_at", { ascending: false }).limit(5000);
  throwOnError(fdvResult.error, "read reported FDV");
  const reported = reportedFdvFromRecords(((fdvResult.data ?? []) as unknown as MarketFieldRecord[]).slice().reverse());
  for (const [tokenId, entry] of Object.entries(reported)) external.fdv![tokenId] = { value: entry.value, collectedAt: entry.collectedAt };
  return external;
}

async function readTokens(client: SupabaseAdminClient): Promise<TokenInput[]> {
  const { tokenIds } = collectionShard();
  const all: TokenInput[] = [];
  for (let offset = 0; ; offset += PAGE_SIZE) {
    const { data, error } = await client.from("tokens").select("id,chain_id,name,symbol").order("id").range(offset, offset + PAGE_SIZE - 1);
    throwOnError(error, "read tokens");
    const page = (data ?? []) as TokenInput[];
    all.push(...page.filter((token) => tokenIds.has(token.id)));
    if (page.length < PAGE_SIZE) return all;
  }
}

export const STATEMENT_TIMEOUT_RETRY_DELAY_MS = 2_000;

/**
 * Retries a read once when PostgREST cancels it for exceeding the API role's 8 s statement timeout. Both metric-input RPCs take
 * 50-80 ms with warm caches but over a second from cold storage (measured 2026-11-28), and on the free tier a cold read that
 * coincides with other disk work occasionally passes 8 s: 10 metrics failures in 72 h on the original project and 2 on shard B.
 * The first attempt leaves the pages cached, so the retry is fast. Any other error, or a second timeout, is thrown unchanged.
 */
export async function retryOnStatementTimeout<T>(read: () => Promise<T>, sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms))): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (!(error instanceof Error) || !/statement timeout/i.test(error.message)) throw error;
    await sleep(STATEMENT_TIMEOUT_RETRY_DELAY_MS);
    return read();
  }
}

/**
 * Both reads below call dedicated RPCs (20261007160000_metrics_calc_server_side_collapse)
 * instead of observation-reads.ts's readLatestObservations/readObservationWindow: those
 * fetch every row in a bounded window over the wire and collapse to the few rows actually
 * needed in application memory, which was measured as this project's single largest
 * Supabase-egress contributor (~25MB/run; metrics runs ~96 times/day). The RPCs do the
 * identical collapse server side (latest-per-group; two-most-recent-points-per-series,
 * including retained daily aggregates, plus the one ~24h-prior point alignedCrossChange needs), so only the rows the engine
 * actually reads cross the wire -- measured live at ~947KB/run for the same data, a ~97%
 * reduction with no change to which rows feed the calculation.
 *
 * Both calls are paged with readPages/.range(): PostgREST applies a default row limit to
 * RPC calls returning sets, same as an ordinary table select, and an unpaginated call
 * silently truncates past it with no error. At 154 tracked tokens this project crossed that
 * limit (latest_observations_bounded: 1,950 rows; metrics_series_recent_points: 1,087 rows,
 * both over the ~1000-row default) and every token whose id sorted alphabetically past the
 * cutoff (observed live: everything from "ethereum-spk" onward) silently lost its
 * volume_24h_usd row from this read, surfacing as "Required input unavailable: CoinGecko
 * 24-hour volume" for volume_to_market_cap on those tokens specifically -- reproducible
 * across multiple calculation runs, not a one-off timing race. Every other read in this
 * codebase already pages through readPages/readLatestObservations for exactly this reason;
 * these two RPC calls were the only ones left unpaginated.
 */
async function readObservations(client: SupabaseAdminClient, tokenIds: string[], now: Date): Promise<ObservationInput[]> {
  const since = new Date(now.getTime() - LATEST_READ_WINDOW_MS).toISOString();
  const [{ rows: latest }, { rows: history }] = await Promise.all([
    retryOnStatementTimeout(() => readPages<ObservationInput>((from, to) => client.rpc("metrics_latest_inputs", {
      p_token_ids: tokenIds,
      p_providers: LATEST_INPUTS.map((input) => input.providerId),
      p_metrics: LATEST_INPUTS.map((input) => input.metricId),
      p_since: since,
    }).range(from, to), "read latest metric inputs (rpc)")),
    retryOnStatementTimeout(() => readPages<ObservationInput>((from, to) => client.rpc("metrics_series_inputs", {
      p_token_ids: tokenIds,
      p_providers: SERIES_INPUTS.map((series) => series.providerId),
      p_metrics: SERIES_INPUTS.map((series) => series.metricId),
      p_now: now.toISOString(),
      p_horizon_hours: 24,
      p_tolerance_hours: 6,
      p_max_lookback_days: SERIES_LOOKBACK_DAYS,
    }).range(from, to), "read metric series inputs (rpc)")),
  ]);
  recordApproxRead(client, latest);
  recordApproxRead(client, history);
  return mergeById(latest, history).sort((a, b) => Date.parse(a.observed_at) - Date.parse(b.observed_at) || a.id - b.id);
}

type ExistingCalculatedRow = { id: number; token_id: string; chain_id: string; metric_id: string; input_fingerprint: string; calculation_version: string };

const TOUCH_BATCH_SIZE = 1000;

/**
 * Asks the database which of `rows` already match a stored row (same token, chain, metric, input_fingerprint and calculation
 * version). Returns each match as the row's index in `rows` plus the stored id, or null when the function is missing, errors,
 * or answers with anything unexpected, in which case the caller reads the stored fingerprints itself.
 */
async function matchUnchangedOnServer(client: SupabaseAdminClient, rows: CalculatedMetricRow[]): Promise<{ index: number; id: number }[] | null> {
  try {
    const { data, error } = await client.rpc("calculated_metric_unchanged", {
      p_rows: rows.map((row) => ({
        token_id: row.token_id,
        chain_id: row.chain_id,
        metric_id: row.metric_id,
        input_fingerprint: row.input_fingerprint,
        calculation_version: row.calculation_version,
      })),
    });
    if (error || !data || typeof data !== "object") return null;
    const { ords, ids } = data as { ords?: unknown; ids?: unknown };
    if (!Array.isArray(ords) || !Array.isArray(ids) || ords.length !== ids.length) return null;
    const matches: { index: number; id: number }[] = [];
    for (let i = 0; i < ords.length; i += 1) {
      const index = Number(ords[i]) - 1; // positions come back 1-based
      const id = Number(ids[i]);
      if (!Number.isInteger(index) || index < 0 || index >= rows.length || !Number.isFinite(id)) return null;
      matches.push({ index, id });
    }
    return matches;
  } catch {
    return null;
  }
}

/**
 * Splits freshly calculated rows into those that differ from what is stored and those that are
 * identical apart from calculated_at. input_fingerprint hashes every input (source observation ids
 * and values, raw record ids, result, status, reason, details) plus the calculation version, so an
 * equal fingerprint and version means the stored row is already correct. A failed read of the
 * stored fingerprints just treats every row as changed (the previous full-upsert behaviour).
 */
export async function splitUnchangedRows(client: SupabaseAdminClient, rows: CalculatedMetricRow[]) {
  const changed: CalculatedMetricRow[] = [];
  const unchangedIds: number[] = [];
  const unchangedRows: CalculatedMetricRow[] = [];

  // Preferred path: the database compares the fingerprints and returns only which rows match (see
  // 20261211090000_calculated_metric_unchanged_rpc.sql). Reading every stored fingerprint back was about 1.1 MB per run, ~107 MB
  // a day, more than half of this project's Supabase egress. The rows go up (upload is not billed); about 46 KB comes back.
  const matched = await matchUnchangedOnServer(client, rows);
  if (matched) {
    const unchangedAt = new Map(matched.map((match) => [match.index, match.id]));
    rows.forEach((row, index) => {
      const id = unchangedAt.get(index);
      if (id === undefined) changed.push(row);
      else { unchangedIds.push(id); unchangedRows.push(row); }
    });
    return { changed, unchangedIds, unchangedRows };
  }

  let existing: Map<string, ExistingCalculatedRow> | null = null;
  try {
    const { rows: stored, missing } = await readPages<ExistingCalculatedRow>(
      (from, to) => client.from("calculated_metric_observations")
        .select("id,token_id,chain_id,metric_id,input_fingerprint,calculation_version").order("id").range(from, to),
      "read stored calculated metric fingerprints",
    );
    if (!missing) existing = new Map(stored.map((row) => [`${row.token_id}|${row.chain_id}|${row.metric_id}`, row]));
  } catch {
    existing = null;
  }
  for (const row of rows) {
    const previous = existing?.get(`${row.token_id}|${row.chain_id}|${row.metric_id}`);
    if (previous && previous.input_fingerprint === row.input_fingerprint && previous.calculation_version === row.calculation_version) {
      unchangedIds.push(previous.id);
      unchangedRows.push(row);
    } else {
      changed.push(row);
    }
  }
  return { changed, unchangedIds, unchangedRows };
}

export async function runMetricsCalculation(client: SupabaseAdminClient, now = new Date()) {
  const { data: schemaProbe, error: schemaError } = await client
    .from("calculated_metric_observations")
    .select("metric_id")
    .limit(0);
  if (schemaError || schemaProbe === null) {
    throw new Error("Apply supabase/migrations/20260924100000_metrics_engine.sql in the Supabase SQL Editor before calculating metrics.");
  }

  const { data: definitions, error: definitionsError } = await client
    .from("calculated_metric_definitions")
    .select("id");
  throwOnError(definitionsError, "read calculated metric definitions");
  const known = new Set((definitions ?? []).map((row: { id: string }) => row.id));
  const missing = CALCULATED_METRICS.filter((metric) => !known.has(metric.id)).map((metric) => metric.id);
  if (missing.length) throw new Error("The calculated-metric catalog is incomplete; reapply the Phase 9 migration.");

  const tokens = await readTokens(client);
  const tokenIds = tokens.map((token) => token.id);
  const observations = tokenIds.length ? await readObservations(client, tokenIds, now) : [];
  const external = tokenIds.length ? await readEngineExternalInputs(client, tokenIds) : {};

  const calculatedAt = now.toISOString();
  const rows = calculateAllMetrics(tokens, observations, external, calculatedAt);

  const { changed, unchangedIds, unchangedRows } = await splitUnchangedRows(client, rows);
  // calculated_at is what the dashboard's "newest run" read keys on (readDashboardCalculated), so
  // rows whose result did not change must still advance it. A touch sends only ids; rewriting the
  // whole ~900-byte row (formula, provenance, ...) for every unchanged metric was ~2/3 of each run's
  // upload, since most unavailable metrics (no DeFiLlama/DEX source) never change between runs.
  const touchFailed: CalculatedMetricRow[] = [];
  for (let offset = 0; offset < unchangedIds.length; offset += TOUCH_BATCH_SIZE) {
    const { error } = await client.rpc("touch_calculated_metric_observations", {
      p_ids: unchangedIds.slice(offset, offset + TOUCH_BATCH_SIZE),
      p_calculated_at: calculatedAt,
    });
    if (error) touchFailed.push(...unchangedRows.slice(offset, offset + TOUCH_BATCH_SIZE));
  }
  const toUpsert = touchFailed.length ? [...changed, ...touchFailed] : changed;
  // onConflict is (token_id,chain_id,metric_id) only — NOT input_fingerprint. Each run
  // recomputes input_fingerprint from that run's inputs, so including it in the conflict
  // target made every run insert a new row instead of updating the existing one for that
  // metric, growing this table unboundedly (218k rows / 374MB within 6 days in production).
  // The unique constraint on the table still includes input_fingerprint for data integrity,
  // but the upsert target intentionally collapses to "one row per token+chain+metric".
  for (let offset = 0; offset < toUpsert.length; offset += 500) {
    const { error } = await client
      .from("calculated_metric_observations")
      .upsert(toUpsert.slice(offset, offset + 500), { onConflict: "token_id,chain_id,metric_id" });
    throwOnError(error, "upsert calculated metric observations");
  }

  return {
    tokens: tokens.length,
    providerObservationsRead: observations.length,
    storedDexPoolLists: Object.keys(external.pools ?? {}).length,
    rewrittenMetrics: toUpsert.length,
    touchedUnchangedMetrics: unchangedIds.length - touchFailed.length,
    calculatedMetrics: rows.length,
    available: rows.filter((row) => row.status === "available").length,
    unavailable: rows.filter((row) => row.status === "unavailable").length,
    invalid: rows.filter((row) => row.status === "invalid").length,
  };
}
