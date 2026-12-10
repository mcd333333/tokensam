-- Every metrics run (~98 a day) used to read all ~4,300 stored calculated_metric_observations rows (id, token, chain,
-- metric, a 64-character input fingerprint, version: about 1.1 MB over 5 pages) only to learn which rows were unchanged.
-- That was about 107 MB a day of the original project's ~200 MB a day of Supabase egress, which put the organization over
-- the Free plan's 5 GB billing-cycle allowance (6.35 GB used, 2026-12-10).
--
-- This function does the comparison in the database instead. The caller sends the freshly calculated fingerprints (upload is
-- not billed as egress) and gets back only the 1-based positions in that list of the rows that are unchanged, plus their stored
-- ids, as two parallel integer arrays: about 46 KB per run instead of 1.1 MB. A row is unchanged exactly when the stored
-- (token_id, chain_id, metric_id) row has the same input_fingerprint and calculation_version, the same test the application
-- applied before. If this function does not exist the application falls back to reading the fingerprints.

create or replace function public.calculated_metric_unchanged(p_rows jsonb)
returns jsonb
language sql
stable
set search_path = public, pg_catalog
as $function$
  select jsonb_build_object(
    'ords', coalesce(jsonb_agg(m.ord order by m.ord), '[]'::jsonb),
    'ids', coalesce(jsonb_agg(m.id order by m.ord), '[]'::jsonb)
  )
  from (
    select e.ord, c.id
    from jsonb_array_elements(p_rows) with ordinality as e(row, ord)
    join public.calculated_metric_observations c
      on c.token_id = e.row->>'token_id'
     and c.chain_id = e.row->>'chain_id'
     and c.metric_id = e.row->>'metric_id'
    where c.input_fingerprint = e.row->>'input_fingerprint'
      and c.calculation_version = e.row->>'calculation_version'
  ) m;
$function$;

-- Read-only, but it still must not be reachable by the public anon/authenticated API roles.
revoke execute on function public.calculated_metric_unchanged(jsonb) from public, anon, authenticated;
grant execute on function public.calculated_metric_unchanged(jsonb) to service_role;
