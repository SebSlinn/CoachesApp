-- 20261203120000_public_library_usual_pool.sql
-- 1. Poolside "Get a set": the global SwimZone test library (owner_org_id is null), readable
--    WITHOUT signing in, so someone using Poolside on its own can load a useful standard set.
--    Read-only, latest non-retired version of each test, through one function — the table's
--    own RLS (authenticated only) is unchanged, and club/group tests stay private.
-- 2. athlete_profiles.usual_pool: the pool an athlete normally swims in ('25SC' | '50LC' | '25Y'),
--    passed to Poolside when it's opened for them so the pool length is right first time.

create or replace function public.public_test_library()
returns jsonb
language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(to_jsonb(t) order by t.name), '[]'::jsonb)
    from (
      select distinct on (p.key)
             p.id, p.key, p.version, p.name, p.description, p.set_json, p.measures, p.params, p.analyser
        from public.test_protocols p
       where p.owner_org_id is null and not p.retired
       order by p.key, p.version desc
    ) t;
$$;
comment on function public.public_test_library() is
  'The global test library (latest non-retired version of each), for Poolside''s "Get a set" — callable without signing in.';
revoke all on function public.public_test_library() from public;
grant execute on function public.public_test_library() to anon, authenticated;

alter table public.athlete_profiles add column if not exists usual_pool text;
do $$ begin
  alter table public.athlete_profiles add constraint athlete_profiles_usual_pool_chk
    check (usual_pool is null or usual_pool in ('25SC', '50LC', '25Y'));
exception when duplicate_object then null; end $$;
comment on column public.athlete_profiles.usual_pool is
  'Pool the athlete normally swims in (25SC / 50LC / 25Y); Poolside opens with this pool length.';
