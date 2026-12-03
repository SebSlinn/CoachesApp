// public_library_usual_pool.test.mjs — Poolside "Get a set" library function + athlete usual pool, PGlite, self-contained.
//   node supabase/tests/public_library_usual_pool.test.mjs
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';

let pass = 0, fail = 0;
const ok = (n, c, x) => { c ? pass++ : fail++; console.log((c ? '  ✓ ' : '  ✗ ') + n + (c || x === undefined ? '' : '  → ' + x)); };
const A = '11111111-1111-4111-8111-111111111111';
const CLUB = '22222222-2222-4222-8222-222222222222';
const db = new PGlite();
const tryQ = async (sql, p) => { try { return { rows: (await db.query(sql, p)).rows }; } catch (e) { return { error: e.message }; } };

await db.exec(`
  create schema if not exists auth;
  create or replace function auth.uid() returns uuid language sql stable as $$ select null::uuid $$;
  create table public.users (id uuid primary key, email text, full_name text);
  create or replace function public.has_log_access(p_owner uuid, p_action text, p_user uuid default auth.uid())
    returns boolean language sql stable as $$ select true $$;
  create role anon; create role authenticated;
  -- test_protocols as the library migrations leave it (columns this function reads)
  create table public.test_protocols (
    id uuid primary key default gen_random_uuid(), key text not null, version int not null default 1,
    name text not null, description text, owner_org_id uuid, set_json jsonb not null,
    measures text[] not null default array['time']::text[], params jsonb not null default '{}'::jsonb,
    analyser text not null default 'series', locked boolean not null default false, retired boolean not null default false);
  alter table public.test_protocols enable row level security;   -- no anon policy: the table itself stays closed
`);
await db.exec(readFileSync('supabase/migrations/20261006120000_athlete_profiles.sql', 'utf8'));
await db.query(`insert into public.users (id) values ($1)`, [A]);
await db.query(`insert into public.athlete_profiles (athlete_user_id, athlete_type) values ($1, 'sprint')`, [A]);
const SET = JSON.stringify({ fmt: 'swimzone.set/1', blocks: [] });
await db.query(`insert into public.test_protocols (key, version, name, owner_org_id, set_json, retired) values
  ('t30', 1, 'T30 old', null, $1, false),
  ('t30', 2, 'T30', null, $1, false),
  ('gone', 1, 'Retired test', null, $1, true),
  ('club-only', 1, 'Club private', $2, $1, false)`, [SET, CLUB]);

console.log('\nApplying 20261203120000_public_library_usual_pool.sql (twice — must be re-runnable)');
const MIG = readFileSync('supabase/migrations/20261203120000_public_library_usual_pool.sql', 'utf8');
let applied; try { await db.exec(MIG); await db.exec(MIG); applied = true; } catch (e) { applied = e.message; }
ok('migration applies and re-applies', applied === true, applied);

console.log('\nGet a set — as anon (not signed in)');
await db.exec('set role anon');
const lib = await tryQ('select public.public_test_library() as l');
ok('anon can call public_test_library()', !lib.error, lib.error);
const list = lib.rows ? lib.rows[0].l : [];
ok('latest version only', list.filter((p) => p.key === 't30').length === 1 && list.find((p) => p.key === 't30')?.version === 2, JSON.stringify(list.map((p) => p.key + 'v' + p.version)));
ok('retired tests left out', !list.some((p) => p.key === 'gone'));
ok('club tests left out', !list.some((p) => p.key === 'club-only'));
ok('carries the set and analyser', !!list[0]?.set_json && list[0]?.analyser === 'series');
const direct = await tryQ('select * from public.test_protocols');
ok('table itself still closed to anon', !!direct.error || direct.rows.length === 0, JSON.stringify(direct.rows?.length));
await db.exec('reset role');

console.log('\nUsual pool on athlete_profiles');
ok('saves 50LC', !(await tryQ(`update public.athlete_profiles set usual_pool = '50LC' where athlete_user_id = $1`, [A])).error);
ok('saves 25SC and 25Y', !(await tryQ(`update public.athlete_profiles set usual_pool = '25SC' where athlete_user_id = $1`, [A])).error
  && !(await tryQ(`update public.athlete_profiles set usual_pool = '25Y' where athlete_user_id = $1`, [A])).error);
ok('rejects an unknown pool', !!(await tryQ(`update public.athlete_profiles set usual_pool = '33m' where athlete_user_id = $1`, [A])).error);
ok('clearing it is allowed', !(await tryQ(`update public.athlete_profiles set usual_pool = null where athlete_user_id = $1`, [A])).error);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
