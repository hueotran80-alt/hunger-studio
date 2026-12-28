/** Real migration/RPC checks in a throwaway local cluster. No TCP or developer database. */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const bindir = execFileSync('pg_config', ['--bindir'], { encoding: 'utf8' }).trim();
const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');
const schema = read('../cloudflare/supabase_schema.sql');
const fixture = name => read('./fixtures/pre-ga/' + name + '.sql');
const tmp = mkdtempSync('/tmp/studio-pg-');
const data = join(tmp, 'db');
const run = (name, args, input = '') => execFileSync(join(bindir, name), args, {
  input, encoding: 'utf8', stdio: 'pipe', timeout: 30000,
  env: { PATH: process.env.PATH, HOME: tmp, LC_ALL: 'C', PGOPTIONS: '-c client_min_messages=warning -c plpgsql.check_asserts=on' },
});
let database = 'postgres';
const sql = input => run('psql', ['-XqAt', '--set=ON_ERROR_STOP=1', '-h', tmp, '-U', 'postgres', '-d', database], input).trim();
const ddl = `
create schema storage;
create table storage.buckets (id text primary key, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]);
create table storage.objects(id uuid primary key);
create schema auth;
create table auth.users(id uuid primary key);
grant usage on schema auth to fixture_auth;
grant select, delete on auth.users to fixture_auth;
`;
let started = false;
try {
  run('initdb', ['-D', data, '-U', 'postgres', '--auth-local=trust', '--auth-host=reject', '--no-locale', '-E', 'UTF8']);
  run('pg_ctl', ['-D', data, '-l', join(tmp, 'pg.log'), '-o',
    "-k " + tmp + " -h '' -F -c shared_buffers=16MB -c max_connections=8", '-w', 'start']);
  started = true;
  console.log('PostgreSQL ' + sql('show server_version;') + ' (private Unix socket)');
  sql('create role service_role bypassrls; create role anon; create role authenticated; create role fixture_auth; create database upgrade;');
  const migration = schema.match(/^-- BEGIN AUD-SEC-10$[\s\S]*?^-- END AUD-SEC-10$/m)?.[0];
  assert.ok(migration, 'missing SQL migration');
  const checks = fixture('assert');
  sql(ddl);
  sql(schema);
  sql(`begin;
    ${fixture('legacy')}
    update cloud_payments set currency='VND', minimum_amount=69000, variant_id='' where provider='sepay';
    ${checks}
    rollback;`);
  console.log('ok   fresh installation, RPCs, deletion, accounting and grants');

  database = 'upgrade';
  sql(ddl);
  // Model a renamed pre-GA CASCADE and the old 4-argument RPC, without needing Git history.
  const old = schema.replace(migration, () => `
    create function public.cloud_mark_payment_paid(text,text,integer,text) returns jsonb
      language sql as $$ select '{}'::jsonb; $$;`)
    .replace('user_id uuid references public.cloud_users(id) on delete set null',
      'user_id uuid not null constraint old_owner references public.cloud_users(id) on delete cascade');
  assert.match(old, /constraint old_owner/);
  sql(old);
  sql(fixture('legacy'));
  sql("insert into cloud_users(id,email) values('10000000-0000-0000-0000-000000000002','orphan@example.invalid');");
  sql('begin;\n' + migration + '\nrollback;');
  assert.equal(sql(`select count(*) from cloud_payments where user_id is not null
    and to_regprocedure('cloud_mark_payment_paid(text,text,integer,text)') is not null
    and to_regclass('cloud_storage_cleanup') is null;`), '2', 'rollback must restore the pre-migration schema');
  for (let i = 0; i < 2; i++) sql('begin;\n' + migration + '\ncommit;');
  assert.equal(sql("select count(*) from cloud_users where email='orphan@example.invalid';"), '1');
  sql('begin;\n' + checks + '\nrollback;');
  console.log('ok   migrated twice with historical rows, legacy orphan and renamed FK');

  const mutants = [
    ['SEC10_SQL_NULL', 'coalesce(p_paid_amount, 0) <= 0', 'p_paid_amount <= 0'],
    ['SEC10_SQL_CURRENCY', 'p_currency is distinct from v_payment.currency', 'false'],
    ['SEC10_SQL_VARIANT', 'p_variant_id is distinct from v_payment.variant_id', 'false'],
    ['SEC10_SQL_UNDERPAY', 'p_paid_amount < v_payment.minimum_amount', 'false'],
    ['SEC10_SCRUB', 'if new.user_id is null then', 'if false then'],
    ['SEC10_LATE_CREDIT', 'if v_payment.user_id is null then', 'if false then'],
    ['SEC10_MANIFEST', "and path <> '' having", "and false having"],
    ['SEC10_RETAIN', 'on delete set null', 'on delete cascade'],
  ];
  for (const [id, from, to] of mutants) {
    assert.equal(migration.split(from).length, 2, id + ' anchor');
    const reset = id === 'SEC10_RETAIN' ? 'alter table cloud_payments drop constraint cloud_payments_user_id_fkey;' : '';
    const mutant = migration.replace(from, to);
    assert.throws(() => sql('begin;\n' + reset + '\n' + mutant + '\n' + checks + '\nrollback;'),
      e => e.status === 3 && e.stderr.includes('ERROR:  ' + id), id + ' must fail at the intended assertion');
    console.log('kill ' + id);
  }
  sql('begin;\n' + checks + '\nrollback;');
  console.log('PASS 8 SQL mutations and final clean control');
} finally {
  if (started) run('pg_ctl', ['-D', data, '-m', 'fast', '-w', 'stop']);
  rmSync(tmp, { recursive: true, force: true });
}
