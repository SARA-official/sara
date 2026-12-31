/*
 * Proof for plan item 24.6 (TD-017 pattern): EXECUTE on three SECURITY DEFINER functions is removed from
 * PUBLIC, anon and authenticated by the chain, WITHOUT changing their owner (they execute with the owner's
 * privileges) and without anything the migration role cannot do.
 *
 *   pnpm test-db:prove-definer-functions-rights
 *   (= pnpm test-db run --mode schema-v1 --timeout 900 -- pnpm exec tsx scripts/test-db/prove-definer-functions-rights.ts)
 *
 * The test database is built by `cli.mjs fresh`, so its state AT START proves that a database created from
 * the chain converges (cli.mjs convergeDefinerFunctionAccess revokes as the administrator before Flyway).
 * The other states are emulated inside rolled-back transactions:
 *   baseline   owner kept, EXECUTE for PUBLIC/anon/authenticated/service_role/sara_app (schema.sql, Shared, Dev)
 *   demo-hand  owner kept, grants already revoked by hand (Demo after demo-revoke.sql)
 * and the migration file is run as Flyway runs it: SET ROLE sara_migration_executor, SET ROLE sara_migration_admin.
 * Behaviour after the revoke: the invitation confirm path as sara_app (and service_role), anon/authenticated
 * get 42501 "permission denied for function", the clear_closed trigger fires for sara_app and the
 * handle_new_user trigger fires for supabase_auth_admin -- also with every role-specific EXECUTE removed,
 * because trigger execution does not check the firing role's EXECUTE.
 * Report: PROOF_REPORT (JSON) or stdout. Non-zero exit on any deviation.
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import pg from 'pg'
import { resolveProofTarget } from './proof-target'

const CONFIRM = 'public.confirm_invited_auth_user_email(uuid,text,uuid)'
const CLEAR = 'public.clear_closed_bootstrap_invitation_secret()'
const NEWUSER = 'public.handle_new_user()'
const FNS = [CONFIRM, CLEAR, NEWUSER]
const ROLES = [
  'anon',
  'authenticated',
  'service_role',
  'sara_app',
  'supabase_auth_admin',
  'sara_migration_admin',
]
const migrationDir = resolve(process.cwd(), 'database/migrations')
const migrationFile = readdirSync(migrationDir).find((name) =>
  /__definer_functions_revoke_public_anon_authenticated\.sql$/u.test(name)
)
assert.ok(migrationFile, 'revoke migration not found')
const MIGRATION_SQL = readFileSync(resolve(migrationDir, migrationFile), 'utf8')

type Row = Record<string, unknown>
type Outcome = { code: string; message: string }

async function main() {
  const target = await resolveProofTarget()
  const c = new pg.Client({ connectionString: target.url })
  await c.connect()
  const report: Record<string, unknown> = {
    started: new Date().toISOString(),
    migration: migrationFile,
  }
  const failures: string[] = []

  const state = async (fn: string): Promise<Row> => {
    const roles = ROLES.map(
      (r) => `has_function_privilege('${r}', p.oid, 'EXECUTE') AS "${r}"`
    ).join(', ')
    return (
      await c.query(
        `SELECT pg_get_userbyid(p.proowner) AS owner, p.proacl::text AS acl, p.prosecdef,
                p.prorettype::regtype::text AS returns, ${roles},
                EXISTS (SELECT 1 FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a WHERE a.grantee = 0) AS public_exec
           FROM pg_proc p WHERE p.oid = $1::regprocedure`,
        [fn]
      )
    ).rows[0]
  }
  const states = async (): Promise<Record<string, Row>> =>
    Object.fromEntries(await Promise.all(FNS.map(async (f) => [f, await state(f)])))
  const converged = (s: Row) => !s.anon && !s.authenticated && !s.public_exec
  async function inTx<T>(body: () => Promise<T>): Promise<T> {
    await c.query('BEGIN')
    try {
      return await body()
    } finally {
      await c.query('ROLLBACK')
    }
  }
  async function attempt(sql: string, params: unknown[] = []): Promise<Outcome> {
    await c.query('SAVEPOINT a')
    try {
      await c.query(sql, params)
      await c.query('RELEASE SAVEPOINT a')
      return { code: 'ok', message: '' }
    } catch (e) {
      await c.query('ROLLBACK TO SAVEPOINT a')
      const err = e as { code?: string; message?: string }
      return { code: err.code ?? 'error', message: err.message ?? '' }
    }
  }
  const compact = (o: Outcome) => (o.code === 'ok' ? 'ok' : `${o.code}: ${o.message.slice(0, 400)}`)
  const asFlyway = async () => {
    await c.query('SET LOCAL ROLE sara_migration_executor')
    await c.query('SET LOCAL ROLE sara_migration_admin') // flyway.initSql
  }
  const baselineEmulation = async () => {
    for (const fn of FNS) {
      await c.query(
        `GRANT EXECUTE ON FUNCTION ${fn} TO PUBLIC, anon, authenticated, service_role, sara_app`
      )
    }
  }
  const adminRevoke = async () => {
    for (const fn of FNS)
      await c.query(`REVOKE EXECUTE ON FUNCTION ${fn} FROM PUBLIC, anon, authenticated`)
  }
  const as = async <T>(role: string, body: () => Promise<T>): Promise<T> => {
    await c.query(`SET LOCAL ROLE ${role}`)
    try {
      return await body()
    } finally {
      await c.query('RESET ROLE')
    }
  }

  try {
    // 0. state of a database created from the chain
    report.at_start_fresh_chain = await states()
    const s0 = report.at_start_fresh_chain as Record<string, Row>
    if (target.disposable) {
      for (const fn of FNS) {
        if (!converged(s0[fn])) failures.push(`fresh chain did not converge: ${fn}`)
        if (s0[fn].owner === 'sara_migration_admin')
          failures.push(`owner was moved to sara_migration_admin: ${fn}`)
        if (!s0[fn].sara_app || !s0[fn].service_role)
          failures.push(`fresh chain lost EXECUTE for sara_app/service_role: ${fn}`)
        if (!s0[fn].prosecdef) failures.push(`not SECURITY DEFINER any more: ${fn}`)
      }
    }
    report.returns = Object.fromEntries(FNS.map((f) => [f, s0[f].returns]))

    // 1. why a pure migration cannot do it: baseline state, Flyway's role (owner is not reachable)
    report.baseline_flyway_role = await inTx(async () => {
      await baselineEmulation()
      const before = await states()
      await asFlyway()
      const out = {
        before,
        revoke_in_migration_file: compact(await attempt(MIGRATION_SQL)),
      }
      await c.query('RESET ROLE')
      return out
    })
    const b = report.baseline_flyway_role as { revoke_in_migration_file: string }
    if (
      !b.revoke_in_migration_file.startsWith('42501') ||
      !b.revoke_in_migration_file.includes('administrator')
    )
      failures.push('migration as Flyway role did not stop naming the administrator statement')

    // 2. convergence by an administrator (cli.mjs fresh/adopt, or the statements for a live database)
    report.converged = await inTx(async () => {
      await baselineEmulation()
      await adminRevoke()
      await asFlyway()
      const first = compact(await attempt(MIGRATION_SQL))
      const second = compact(await attempt(MIGRATION_SQL))
      await c.query('RESET ROLE')
      return { first_run: first, second_run: second, after: await states() }
    })
    const cv = report.converged as {
      first_run: string
      second_run: string
      after: Record<string, Row>
    }
    if (cv.first_run !== 'ok' || cv.second_run !== 'ok')
      failures.push('migration after administrator revoke failed')
    for (const fn of FNS) {
      if (!converged(cv.after[fn]) || !cv.after[fn].sara_app || !cv.after[fn].service_role)
        failures.push('converged ACL wrong: ' + fn)
      if (cv.after[fn].owner !== s0[fn].owner) failures.push('owner changed: ' + fn)
    }

    // 3. database whose grants were removed by hand (Demo): migration is a clean no-op
    report.demo_by_hand = await inTx(async () => {
      await baselineEmulation()
      await adminRevoke()
      await asFlyway()
      const run = compact(await attempt(MIGRATION_SQL))
      await c.query('RESET ROLE')
      return { run, after: await states() }
    })
    if ((report.demo_by_hand as { run: string }).run !== 'ok')
      failures.push('hand-revoked state: migration not a clean no-op')

    // 3b. a partial state (only confirm_invited... still exposed) is revoked function by function
    report.partial = await inTx(async () => {
      await baselineEmulation()
      await c.query(`REVOKE EXECUTE ON FUNCTION ${CLEAR} FROM PUBLIC, anon, authenticated`)
      await c.query(`REVOKE EXECUTE ON FUNCTION ${NEWUSER} FROM PUBLIC, anon, authenticated`)
      await c.query(`REVOKE EXECUTE ON FUNCTION ${CONFIRM} FROM anon`) // authenticated left
      // run as the (emulated) administrator who is also a member of the owner: cli.mjs path needs none
      const run = compact(await attempt(MIGRATION_SQL))
      return { run_as_admin: run, after: await states() }
    })

    // 4. behaviour after the revoke
    report.behaviour = await inTx(async () => {
      const out: Record<string, unknown> = {}
      await baselineEmulation()
      await adminRevoke()
      await asFlyway()
      await c.query(MIGRATION_SQL)
      await c.query('RESET ROLE')

      // the test database's auth.users is a minimal stand-in; GoTrue's real table has these two columns, and
      // confirm_invited_auth_user_email reads them. Added inside this rolled-back transaction only.
      await c.query(
        'ALTER TABLE auth.users ADD COLUMN IF NOT EXISTS email_confirmed_at timestamptz, ADD COLUMN IF NOT EXISTS deleted_at timestamptz'
      )
      // Demo/Supabase: the function owner `postgres` holds UPDATE on auth.users and auth.identities (measured);
      // the test stand-in tables do not grant it, which is a fixture artifact, not part of what is proved.
      await c.query('GRANT ALL ON auth.users, auth.identities TO postgres')
      const tenant = randomUUID()
      const user = randomUUID()
      const email = `proof-24-6-${user.slice(0, 8)}@invalid.example`
      const inv = randomUUID()
      await c.query('INSERT INTO public.tenant(id,name) VALUES($1,$2)', [
        tenant,
        `proof-24-6-${tenant}`,
      ])
      await c.query(
        `INSERT INTO auth.users (id, aud, role, email, encrypted_password, raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
         VALUES ($1,'authenticated','authenticated',$2,'','{"provider":"email"}','{}', now(), now())`,
        [user, email]
      )
      await c.query(
        `INSERT INTO public.tenant_invitations (id, tenant_id, email, role, token_hash, expires_at)
         VALUES ($1,$2,$3,'user',$4, now() + interval '1 day')`,
        [inv, tenant, email, 'h'.repeat(64)]
      )
      await c.query(
        `INSERT INTO public.tenant_bootstrap_operation (idempotency_key, request_hash, actor_user_id, reason, request_id, tenant_id, tenant_name, owner_email, invitation_id, invitation_token_ciphertext)
         VALUES ($1,$2,$3,'proof 24.6','proof',$4,'proof',$5,$6,'ciphertext-to-clear')`,
        [randomUUID(), 'a'.repeat(64), user, tenant, email, inv]
      )
      const setTenant = () =>
        c.query(
          `SELECT set_config('app.tenant_id', $1, true), set_config('app.is_platform_admin', 'false', true)`,
          [tenant]
        )
      const ciphertext = async () =>
        (
          await c.query(
            'SELECT invitation_token_ciphertext AS v FROM public.tenant_bootstrap_operation WHERE invitation_id = $1',
            [inv]
          )
        ).rows[0].v

      // 4a. confirm before the invitation is accepted: sara_app reaches the function body and is refused there
      const confirmCall = (role: string) =>
        as(role, () =>
          attempt('SELECT public.confirm_invited_auth_user_email($1,$2,$3)', [user, email, tenant])
        )
      out.confirm_unaccepted_as_sara_app = compact(await confirmCall('sara_app'))

      // 4b. accepting the invitation fires clear_closed_bootstrap_invitation_secret for sara_app
      out.ciphertext_before = await ciphertext()
      await as('sara_app', async () => {
        await setTenant()
        out.accept_update = compact(
          await attempt(
            'UPDATE public.tenant_invitations SET accepted_by = $1, accepted_at = now() WHERE id = $2',
            [user, inv]
          )
        )
      })
      out.ciphertext_after_trigger = await ciphertext()
      if (out.accept_update !== 'ok')
        failures.push('accept update as sara_app failed: ' + out.accept_update)
      if (out.ciphertext_after_trigger !== null)
        failures.push('clear_closed trigger did not clear the secret')

      // 4c. confirm after acceptance
      const confirmed = async () =>
        (
          await c.query(
            'SELECT email_confirmed_at IS NOT NULL AS v FROM auth.users WHERE id = $1',
            [user]
          )
        ).rows[0].v
      const reset = () =>
        c.query('UPDATE auth.users SET email_confirmed_at = NULL WHERE id = $1', [user])
      for (const role of ['anon', 'authenticated']) {
        const r = await confirmCall(role)
        out[`${role}_confirm`] = compact(r)
        if (r.code !== '42501' || !/permission denied for function/u.test(r.message))
          failures.push(`${role} was not stopped at EXECUTE: ${compact(r)}`)
        if (await confirmed()) failures.push(`${role} confirmed an address`)
      }
      for (const role of ['sara_app', 'service_role']) {
        const r = await confirmCall(role)
        out[`${role}_confirm`] = compact(r)
        if (r.code !== 'ok') failures.push(`${role} lost the confirm path: ${compact(r)}`)
        if (!(await confirmed())) failures.push(`${role} call did not confirm the address`)
        await reset()
      }

      // 4d. trigger functions are not RPC-callable for anyone
      for (const [name, fn] of [
        ['clear', 'clear_closed_bootstrap_invitation_secret'],
        ['new_user', 'handle_new_user'],
      ]) {
        for (const role of ['anon', 'authenticated']) {
          const r = await as(role, () => attempt(`SELECT public.${fn}()`))
          out[`${name}_direct_as_${role}`] = compact(r)
          if (r.code !== '42501')
            failures.push(`${role} was not stopped at EXECUTE on ${fn}: ${compact(r)}`)
        }
      }

      // 4e. handle_new_user trigger: no trigger is attached to auth.users in the chain (measured), so attach
      //     one for the duration of this transaction and insert as the role GoTrue uses
      out.auth_users_triggers_at_start = (
        await c.query(
          `SELECT tgname FROM pg_trigger WHERE tgrelid = 'auth.users'::regclass AND NOT tgisinternal ORDER BY 1`
        )
      ).rows.map((r) => r.tgname)
      await c.query(
        'CREATE TRIGGER proof_24_6_new_user AFTER INSERT ON auth.users FOR EACH ROW EXECUTE FUNCTION public.handle_new_user()'
      )
      const newUser = async (label: string) => {
        const id = randomUUID()
        const r = await as('supabase_auth_admin', () =>
          attempt(
            `INSERT INTO auth.users (id, aud, role, email, encrypted_password, raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
             VALUES ($1,'authenticated','authenticated',$2,'',$3,'{}', now(), now())`,
            [
              id,
              `proof-24-6-${label}-${id.slice(0, 8)}@invalid.example`,
              JSON.stringify({ tenant_id: tenant }),
            ]
          )
        )
        const profile = (
          await c.query('SELECT 1 FROM public.user_profiles WHERE user_id = $1', [id])
        ).rowCount
        return { insert_as_supabase_auth_admin: compact(r), profile_created: profile === 1 }
      }
      out.new_user_trigger = await newUser('a')
      if (
        (out.new_user_trigger as Row).insert_as_supabase_auth_admin !== 'ok' ||
        !(out.new_user_trigger as Row).profile_created
      )
        failures.push('handle_new_user trigger did not work after the revoke')

      // 4f. the strictest case: no role at all is granted EXECUTE on the two trigger functions
      await c.query(`REVOKE EXECUTE ON FUNCTION ${CLEAR} FROM sara_app, service_role`)
      await c.query(`REVOKE EXECUTE ON FUNCTION ${NEWUSER} FROM sara_app, service_role`)
      out.new_user_trigger_no_execute_grants = await newUser('b')
      if (!(out.new_user_trigger_no_execute_grants as Row).profile_created)
        failures.push('handle_new_user trigger needs a caller EXECUTE grant')
      const inv2 = randomUUID()
      await c.query(
        `INSERT INTO public.tenant_invitations (id, tenant_id, email, role, token_hash, expires_at)
         VALUES ($1,$2,$3,'user',$4, now() + interval '1 day')`,
        [inv2, tenant, `proof-24-6-2-${user.slice(0, 8)}@invalid.example`, 'g'.repeat(64)]
      )
      await c.query(
        `INSERT INTO public.tenant_bootstrap_operation (idempotency_key, request_hash, actor_user_id, reason, request_id, tenant_id, tenant_name, owner_email, invitation_id, invitation_token_ciphertext)
         VALUES ($1,$2,$3,'proof 24.6','proof',$4,'proof','x@invalid.example',$5,'ciphertext-2')`,
        [randomUUID(), 'b'.repeat(64), user, tenant, inv2]
      )
      await as('sara_app', async () => {
        await setTenant()
        out.accept_update_no_execute_grants = compact(
          await attempt('UPDATE public.tenant_invitations SET revoked_at = now() WHERE id = $1', [
            inv2,
          ])
        )
      })
      const cipher2 = (
        await c.query(
          'SELECT invitation_token_ciphertext AS v FROM public.tenant_bootstrap_operation WHERE invitation_id = $1',
          [inv2]
        )
      ).rows[0].v
      out.clear_trigger_no_execute_grants_cleared = cipher2 === null
      if (cipher2 !== null) failures.push('clear_closed trigger needs a caller EXECUTE grant')
      return out
    })
  } finally {
    await c.query('ROLLBACK').catch(() => undefined)
    await c.end()
  }
  report.failures = failures
  report.verdict = failures.length === 0 ? 'PASS' : 'FAIL'
  const json = JSON.stringify(report, null, 2)
  if (process.env.PROOF_REPORT) writeFileSync(process.env.PROOF_REPORT, json + '\n')
  console.log(json)
  if (failures.length > 0) process.exit(1)
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
