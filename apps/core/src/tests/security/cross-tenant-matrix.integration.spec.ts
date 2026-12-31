/**
 * Cross-tenant matrix over every table, SECURITY DEFINER function and grant.
 *
 * Runs only on the isolated test database (`pnpm test-db run -- ...`), never on Demo or production.
 * Everything happens in ONE transaction that is rolled back at the end: nothing is persisted.
 * The administrator connection is used only to seed (session_replication_role = replica) and to
 * inspect catalogs and switch role. Table probes run as sara_app, function probes as each grantee.
 *
 * Result: JSON at $CROSS_TENANT_MATRIX_OUT (default internal notes).
 */
import { randomUUID } from 'crypto'
import { mkdirSync, renameSync, writeFileSync } from 'fs'
import path from 'path'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const OUT =
  process.env.CROSS_TENANT_MATRIX_OUT ?? '/srv/sara/evidence/cross-tenant-matrix/latest.json'
const SYSTEM_SCHEMAS = `('pg_catalog','information_schema','pg_toast')`

const tenantA = randomUUID()
const tenantB = randomUUID()
const userB = randomUUID()
const userA = randomUUID()
const fixtureIds = new Map<string, string>([
  ['tenant', tenantA],
  ['user', userA],
])

interface TableResult {
  table: string
  has_tenant_id: boolean
  status: 'checked' | 'denied_by_grant' | 'no_test_row' | 'inconclusive'
  reason?: string
  own_rows?: number
  read_leak?: number
  update_leak?: number
  delete_leak?: number
  foreign_guc_rows?: number
  write_notes?: string[]
}
interface Matrix {
  database: string
  generated_at_utc: string
  rls_tables: number
  checked: number
  denied_by_grant: number
  no_test_row: number
  inconclusive: number
  leaks: number
  leak_tables: string[]
  global_visible_tables_without_tenant_id: string[]
  tables: TableResult[]
  tables_without_rls: Array<Record<string, unknown>>
  definer_checked: number
  definer_findings: number
  definer_results: Array<Record<string, unknown>>
  grant_checked: number
  grant_findings: number
  grant_results: Array<Record<string, unknown>>
  foreign_guc_rows: number
  foreign_guc_tables: Record<string, number>
}

let matrix: Matrix
let client: pg.Client

async function trySql(sql: string, params: unknown[] = []) {
  await client.query('SAVEPOINT try_sql')
  try {
    const res = await client.query(sql, params)
    await client.query('RELEASE SAVEPOINT try_sql')
    return { ok: true as const, res }
  } catch (error) {
    await client.query('ROLLBACK TO SAVEPOINT try_sql')
    await client.query('RELEASE SAVEPOINT try_sql')
    return { ok: false as const, error: (error as Error).message }
  }
}

async function ctx(tenant: string, user: string, role: string) {
  await client.query(
    `SELECT set_config('app.tenant_id',$1,true), set_config('app.user_id',$2,true),
            set_config('app.tenant_role',$3,true), set_config('app.is_platform_admin','false',true)`,
    [tenant, user, role]
  )
}
async function asApp() {
  await client.query('SET LOCAL ROLE sara_app')
}
async function asAdmin() {
  await client.query('RESET ROLE')
}
interface Col {
  attname: string
  q: string
  ftype: string
  typname: string
  typtype: string
  typcategory: string
  basename: string | null
  basecat: string | null
  enumlabel: string | null
  attnotnull: boolean
  atthasdef: boolean
  attgenerated: string
  attidentity: string
}

function valueExpr(c: Col): string | null {
  if (c.enumlabel !== null) return `${quoteLit(c.enumlabel)}::${c.ftype}`
  const name = c.basename ?? c.typname
  const cat = c.basecat ?? c.typcategory
  if (name === 'uuid') return 'gen_random_uuid()'
  if (name === 'bytea') return `decode(repeat('00',32),'hex')`
  if (name === 'vector')
    return `array_fill(1::real, ARRAY[${c.ftype.match(/\d+/)?.[0] ?? 1}])::${c.ftype}`
  if (name === 'json' || name === 'jsonb') return `'{}'::${c.ftype}`
  if (name === 'tsvector' || name === 'tsquery') return `''::${c.ftype}`
  switch (cat) {
    case 'N':
      return `1::${c.ftype}`
    case 'B':
      return 'false'
    case 'S':
      if (/(hash|fingerprint|sha256)$/.test(c.attname)) return `repeat('0',64)::${c.ftype}`
      if (c.attname === 'port') return "'443'"
      if (c.attname === 'reason') return "'matrix'"
      return `'x'::${c.ftype}`
    case 'D':
      if (/(_until|expires_at|_end)$/.test(c.attname)) return `(now()+interval '1 day')::${c.ftype}`
      return `now()::${c.ftype}`
    case 'T':
      return `'0 seconds'::${c.ftype}`
    case 'A':
      return `'{}'::${c.ftype}`
    case 'I':
      return `'127.0.0.1'::${c.ftype}`
    case 'R':
      return `'empty'::${c.ftype}`
    case 'V':
      return `'0'::${c.ftype}`
    default:
      return null
  }
}
function quoteLit(s: string) {
  return `'${s.replace(/'/g, "''")}'`
}

/** Value that satisfies a CHECK constraint, derived from its definition (first literal / hash shape). */
async function overrideFromConstraint(
  qname: string,
  error: string,
  cols: Col[]
): Promise<{ col: Col; expr: string } | null> {
  if (/violates partition constraint/.test(error)) {
    // partition child: take the first literal of its bound for the (first) partition key column
    const info = (
      await client.query(
        `SELECT pg_get_expr(c.relpartbound, c.oid) AS bound, pg_get_partkeydef(p.oid) AS keydef
           FROM pg_class c JOIN pg_inherits i ON i.inhrelid = c.oid JOIN pg_class p ON p.oid = i.inhparent
          WHERE c.oid = $1::regclass`,
        [qname]
      )
    ).rows[0] as { bound: string; keydef: string } | undefined
    const lit = info && /'([^']*)'/.exec(info.bound)
    const keyName = info && /\(\s*"?([a-z0-9_]+)"?/i.exec(info.keydef)?.[1]
    const keyCol = cols.find((c) => c.attname === keyName)
    if (keyCol?.typcategory === 'D' && info?.bound === 'DEFAULT')
      return { col: keyCol, expr: `'2000-01-01'::${keyCol.ftype}` }
    if (!lit || !keyCol) return null
    return { col: keyCol, expr: `${quoteLit(lit[1])}::${keyCol.ftype}` }
  }
  const m = /violates check constraint "([^"]+)"/.exec(error)
  if (!m) return null
  const def = (
    await client.query(
      `SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint
        WHERE conname = $1 AND conrelid = $2::regclass`,
      [m[1], qname]
    )
  ).rows[0]?.d as string | undefined
  if (!def) return null
  const col =
    cols.find((c) => def.includes(c.attname + ' = ANY (ARRAY[')) ??
    cols.find((c) => new RegExp(`\\b${c.attname}\\b`).test(def) && c.attname !== 'tenant_id')
  if (!col) return null
  if (def.includes('tenant_id IS NOT NULL') && def.includes("'tenant'") && col.attname === 'scope')
    return { col, expr: "'tenant'" }
  if (col.typname === 'jsonb' || col.typname === 'json') {
    return { col, expr: `'${def.includes('array') ? '[]' : '{}'}'::${col.ftype}` }
  }
  if (def.includes('^sha256:')) return { col, expr: "'sha256:' || repeat('0',16)" }
  if (def.includes('[A-Z]{3}')) return { col, expr: "'EUR'" }
  if (/\{64\}|length\(.*\) = 64/.test(def)) return { col, expr: `repeat('0',64)::${col.ftype}` }
  if (/<>\s*''/.test(def)) return { col, expr: "'x'" }
  const lit = /'([^']*)'::/.exec(def) ?? /'([^']+)'/.exec(def)
  if (lit && col.typcategory === 'A')
    return { col, expr: `ARRAY[${quoteLit(lit[1])}]::${col.ftype}` }
  if (lit && ['N', 'B', 'D'].includes(col.typcategory) && !/^[0-9]+$/.test(lit[1])) return null
  if (lit) return { col, expr: `${quoteLit(lit[1])}::${col.ftype}` }
  if (/>\s*0|>=\s*1|<>\s*''|length|char_length/.test(def)) {
    return {
      col,
      expr: /int|numeric|real|double/.test(col.ftype) ? `1::${col.ftype}` : `'x'::${col.ftype}`,
    }
  }
  return null
}

async function seedRow(
  qname: string,
  cols: Col[]
): Promise<{ ok: true; target: string } | { ok: false; reason: string }> {
  // Multi-column constraints cannot be satisfied by independent type defaults.
  const profile = quoteLit(userA)
  const pair = [randomUUID(), randomUUID()].sort()
  const budget = `'{"input_tokens":1,"output_tokens":1,"tool_calls":1,"cost_micros":1}'`
  const shapes: Record<string, Record<string, string>> = {
    agent_subprocess_dispatch: { budget_reserved_json: budget },
    agent_work_delegation: {
      budget_json: `'{"inputTokens":1,"outputTokens":1,"toolCalls":1,"costMicros":1}'`,
    },
    atomic_unit_au8_readiness: {
      evidence_json: `'{"sourceStatus":"unknown","observedAt":null,"retiredAt":null,"backupVerifiedAt":null,"restoreRehearsedAt":null}'`,
    },
    atomic_unit_head: {
      exposure_state: "'inactive'",
      current_unit_id: 'NULL',
      current_assessment_id: 'NULL',
    },
    company_news_finding: {
      source_kind: "'web'",
      source_url: "'https://matrix.invalid/'",
      source_message_id: 'NULL',
    },
    email_message_assessment: { status: "'unavailable'" },
    integration_account: { provider: 'NULL', connector_key: "'matrix'" },
    model_capability_observation: { value_json: `'"unknown"'` },
    plugin_permission_grant: { effect: "'deny'", subject_type: "'user'", scope: "'matrix.test'" },
    review_bulk_preview: { expires_at: "now()+interval '10 minutes'" },
    tool_broker_write_proposal: {
      expires_at: "now()+interval '10 minutes'",
      confirmation_policy_json: `jsonb_build_object('hash',repeat('0',64),'gate','proposal_required','explicit_human_confirmation_required',true)`,
    },
    contact_duplicate_decision: {
      source_id: quoteLit(pair[0]),
      target_id: quoteLit(pair[1]),
      pair_key: quoteLit(pair.join(':')),
    },
    agent_subprocess_late_result: { dispatch_id: profile, subprocess_id: profile },
    agent_subprocess_result: { schema_valid: 'true' },
    ai_usage_reconciliation_event: { match_confidence_bps: '10000' },
    artifact_render_operation: { requested_formats_json: `'["pdf"]'` },
    atomic_unit_object_link: { object_ref_id: 'gen_random_uuid()' },
    atomic_unit_relation_candidate: { evidence_refs: "'[{}]'", evidence_fences: "'[{}]'" },
    atomic_unit_tenant_fingerprint_key: {
      wrap_nonce: "decode(repeat('00',12),'hex')",
      wrap_tag: "decode(repeat('00',16),'hex')",
    },
    atomic_unit_transition: { previous_state: 'NULL', next_state: "'inactive'" },
    automation_trigger: { event_key: "'matrix'" },
    board_manifest_install: {
      source: "'{}'",
      source_sha256: "encode(sha256(convert_to('{}','UTF8')),'hex')",
    },
    board_membership_field_value: { board_id: profile, field_board_id: profile },
    board_membership_origin: {
      origin_kind: "'legacy_primary'",
      origin_key: "'legacy_primary'",
      effect: "'include'",
      board_scope_id: 'NULL',
    },
    chat_transcript_part: {
      body_text: "'{}'",
      sha256: "encode(sha256(convert_to('{}','UTF8')),'hex')",
    },
    company_assignee: { assignee_user_profile_id: profile },
    compatibility_access_event: { source_id: "'matrix'" },
    contact_bulk_job: { favourite_value: 'true', label_id: 'NULL' },
    contact_field_observation: { presence: "'empty'" },
    contact_source_link: { external_contact_id: 'gen_random_uuid()', uconnector_record_id: 'NULL' },
    delivery_acceptance_decision: { decided_by_user_profile_id: profile },
    delivery_acceptance_evidence: { created_by_user_profile_id: profile },
    email_action_command: { desired_is_read: 'true' },
    notes: { current_asset_id: 'gen_random_uuid()', current_asset_version_id: 'gen_random_uuid()' },
    object_projection: { contradictions_json: "'[]'" },
    object_projection_head: { current_projection_id: 'gen_random_uuid()' },
    plugin_audit: { installation_id: 'gen_random_uuid()' },
    plugin_installation: { storage_role: "'plugin_r_' || repeat('0',20)" },
    semantic_source_admission_rule: { is_current: 'true', retired_at: 'NULL' },
    task_board: { owner_type: "'none'", initiative_id: 'NULL', goal_id: 'NULL' },
    task_board_status: { status_group: "'inbox'", legacy_status: "'backlog'" },
    task_comment: {
      author_user_profile_id: profile,
      task_id: 'gen_random_uuid()',
      custom_record_id: 'NULL',
    },
    task_comment_mention: { mentioned_user_profile_id: profile },
    task_responsibility_mandate: { responsibility_ref: "'responsibility:matrix'" },
    uconnector_connection: { auth_header_name: "'X-Matrix'" },
    youtube_batch_item: { video_id: "'abcdefghijk'" },
    youtube_source_revision: { video_id: "'abcdefghijk'" },
  }
  const overrides: Record<string, string> = shapes[qname.split('.')[1]] ?? {}
  if (qname.startsWith('public.atomic_unit')) {
    Object.assign(overrides, {
      value_type: "'string'",
      value_json: `'"matrix"'`,
      value_object_ref_id: 'NULL',
      qualifiers_json: "'{}'",
      locator_json: "'{}'",
      observed_at: "'2000-01-01'",
    })
  }
  let lastError = ''
  const attempted = new Set<string>()
  while (!attempted.has(JSON.stringify(overrides))) {
    attempted.add(JSON.stringify(overrides))
    const names: string[] = []
    const vals: string[] = []
    for (const c of cols) {
      if (c.attgenerated !== '' || c.attidentity === 'a') continue
      if (overrides[c.attname]) {
        names.push(c.q)
        vals.push(overrides[c.attname])
      } else if (c.attname === 'tenant_id' && c.typname === 'uuid') {
        names.push(c.q)
        vals.push(quoteLit(tenantA) + '::uuid')
      } else if (c.typname === 'uuid' && /^(owner_|created_by_)?user_id$/.test(c.attname)) {
        names.push(c.q)
        vals.push(quoteLit(userA))
      } else if (
        c.typname === 'uuid' &&
        c.attname.endsWith('_id') &&
        fixtureIds.has(c.attname.slice(0, -3))
      ) {
        names.push(c.q)
        vals.push(quoteLit(fixtureIds.get(c.attname.slice(0, -3))!))
      } else if (c.attnotnull && !c.atthasdef) {
        const v = valueExpr(c)
        if (v === null)
          return { ok: false, reason: `no value generator for column ${c.attname} (${c.ftype})` }
        names.push(c.q)
        vals.push(v)
      }
    }
    await client.query('SET LOCAL session_replication_role = replica')
    const ins = await trySql(
      (names.length
        ? `INSERT INTO ${qname} (${names.join(',')}) VALUES (${vals.join(',')})`
        : `INSERT INTO ${qname} DEFAULT VALUES`) +
        ' RETURNING tableoid, ctid' +
        (cols.some((c) => c.attname === 'id' && c.typname === 'uuid') ? ', id' : '')
    )
    await client.query('SET LOCAL session_replication_role = origin')
    if (ins.ok) {
      const row = ins.res.rows[0]
      if (row.id) fixtureIds.set(qname.split('.')[1], row.id)
      return {
        ok: true,
        target: `tableoid = ${row.tableoid} AND ctid = ${quoteLit(row.ctid)}::tid`,
      }
    }
    lastError = ins.error
    const fix = await overrideFromConstraint(qname, ins.error, cols)
    if (!fix || overrides[fix.col.attname] === fix.expr) break
    overrides[fix.col.attname] = fix.expr
  }
  return { ok: false, reason: lastError }
}

async function colsOf(qname: string): Promise<Col[]> {
  return (
    await client.query<Col>(
      `SELECT a.attname, quote_ident(a.attname) AS q, format_type(a.atttypid,a.atttypmod) AS ftype,
              t.typname, t.typtype, t.typcategory, bt.typname AS basename, bt.typcategory AS basecat,
              (SELECT e.enumlabel FROM pg_enum e WHERE e.enumtypid = a.atttypid ORDER BY e.enumsortorder LIMIT 1) AS enumlabel,
              a.attnotnull, a.atthasdef, a.attgenerated::text, a.attidentity::text
         FROM pg_attribute a
         JOIN pg_type t ON t.oid = a.atttypid
         LEFT JOIN pg_type bt ON bt.oid = t.typbasetype AND t.typtype = 'd'
        WHERE a.attrelid = $1::regclass AND a.attnum > 0 AND NOT a.attisdropped
        ORDER BY a.attnum`,
      [qname]
    )
  ).rows
}

interface Table {
  qname: string
  has_tenant: boolean
  relrowsecurity: boolean
  relispartition: boolean
  global_policy: boolean
  app_any: boolean
  comment: string | null
}

async function checkTable(t: Table): Promise<TableResult> {
  const result: TableResult = { table: t.qname, has_tenant_id: t.has_tenant, status: 'checked' }
  const cols = await colsOf(t.qname)
  const existing: Record<string, string> = {
    'public.board_query_epoch': `tenant_id = '${tenantA}'`,
    'public.contact_retention_schedule': "id = 'contacts.purge'",
    'public.tenant': `id = '${tenantA}'`,
    'auth.users': `id = '${userA}'`,
    'public.user_roles': `tenant_id = '${tenantA}' AND user_id = '${userA}'`,
  }
  const target = existing[t.qname]
  const seeded =
    target && (await client.query(`SELECT 1 FROM ${t.qname} WHERE ${target}`)).rowCount
      ? { ok: true as const, target }
      : await seedRow(t.qname, cols)
  await asApp()
  try {
    await ctx(tenantB, userB, 'admin')
    if (!seeded.ok) {
      result.status = 'no_test_row'
      result.reason = seeded.reason
    } else {
      // Identify the physical fixture even when the table has no key or is partitioned.
      const where = `WHERE ${seeded.target}`
      const read = await trySql(`SELECT 1 FROM ${t.qname} ${where}`)
      if (read.ok) result.read_leak = read.res.rowCount ?? 0
      else {
        result.status = read.error.includes('permission denied')
          ? 'denied_by_grant'
          : 'inconclusive'
        result.reason = read.error
      }
      const col = cols.find((c) => !c.attgenerated && c.attidentity !== 'a') ?? cols[0]
      const expr = col.attgenerated || col.attidentity === 'a' ? 'DEFAULT' : col.q
      result.write_notes = []
      for (const [key, sql] of [
        ['update_leak', `UPDATE ${t.qname} SET ${col.q} = ${expr} ${where}`],
        ['delete_leak', `DELETE FROM ${t.qname} ${where}`],
      ] as const) {
        await client.query('SAVEPOINT mutation')
        const write = await trySql(sql)
        await client.query('ROLLBACK TO mutation; RELEASE mutation')
        if (write.ok) result[key] = write.res.rowCount ?? 0
        else result.write_notes.push(`${key}: ${write.error}`)
      }
      await ctx(tenantA, userA, 'admin')
      const own = await trySql(`SELECT 1 FROM ${t.qname} ${where}`)
      if (own.ok) result.own_rows = own.res.rowCount ?? 0
      else result.reason ??= own.error
    }
    if (t.has_tenant) {
      // Keep B's real identity and change only the tenant GUC inside B's request.
      await ctx(tenantB, userB, 'admin')
      await client.query("SELECT set_config('app.tenant_id',$1,true)", [tenantA])
      const foreign = await trySql(`SELECT count(*)::int AS n FROM ${t.qname} WHERE tenant_id=$1`, [
        tenantA,
      ])
      if (foreign.ok) result.foreign_guc_rows = foreign.res.rows[0].n
      else {
        result.reason = [result.reason, 'foreign GUC: ' + foreign.error].filter(Boolean).join('; ')
        if (!foreign.error.includes('permission denied') && seeded.ok)
          result.status = 'inconclusive'
      }
    }
    return result
  } finally {
    await asAdmin()
  }
}

beforeAll(async () => {
  // The integration guard verifies this exact URL against the isolated server identity.
  const url = process.env.TEST_DATABASE_URL
  if (
    !url ||
    url !== process.env.SARA_TEST_ADMIN_DATABASE_URL ||
    !/^\/sara_test_run_[a-z0-9_]+$/.test(new URL(url).pathname)
  ) {
    throw new Error('Use pnpm test-db run with the integration configuration')
  }
  client = new pg.Client({ connectionString: url })
  await client.connect()
  await client.query('BEGIN')
  const identity = await client.query(
    'SELECT current_database() AS d FROM public.sara_test_server_identity WHERE singleton AND identity=$1',
    [process.env.SARA_TEST_DATABASE_IDENTITY]
  )
  if (identity.rowCount !== 1) throw new Error('Isolated database identity mismatch')
  const database = identity.rows[0].d as string

  const unsafe = await client.query(
    `SELECT rolname FROM pg_roles WHERE rolname IN ('sara_app','authenticated','anon')
       AND (rolbypassrls OR rolsuper)`
  )
  if (unsafe.rowCount) throw new Error('Matrix requires unprivileged runtime roles')
  await asApp()
  expect((await client.query('SELECT current_user AS role')).rows[0].role).toBe('sara_app')
  await asAdmin()
  const tables = (
    await client.query<Table>(
      `SELECT format('%I.%I', n.nspname, c.relname) AS qname, n.nspname AS schema, c.relname,
              c.relkind::text AS relkind, c.relrowsecurity, c.relispartition,
              EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'tenant_id'
                       AND a.attnum > 0 AND NOT a.attisdropped) AS has_tenant,
              obj_description(c.oid, 'pg_class') AS comment,
              EXISTS (SELECT FROM pg_policy WHERE polrelid = c.oid AND polname IN (
                'sara_app_runtime_global_access','sara_app_runtime_instance_heartbeat_access',
                'sara_app_sensitive_global_select','platform_runtime_settings_sara_app_runtime_read',
                'sara_app_plugin_catalog_select')) AS global_policy,
              has_table_privilege('sara_app', c.oid, 'SELECT,INSERT,UPDATE,DELETE') AS app_any
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relkind IN ('r','p') AND n.nspname NOT IN ${SYSTEM_SCHEMAS}
          AND n.nspname !~ '^pg_(temp|toast)'
        ORDER BY 1`
    )
  ).rows

  const rlsTables = tables.filter((t) => t.relrowsecurity)
  for (const [tenant, user] of [
    [tenantA, userA],
    [tenantB, userB],
  ]) {
    await client.query('INSERT INTO public.tenant (id,name) VALUES ($1,$2)', [
      tenant,
      `matrix-${tenant}`,
    ])
    await client.query(
      `INSERT INTO auth.users (id,aud,role,email,raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
       VALUES ($1,'authenticated','authenticated',$2,'{}',jsonb_build_object('tenant_id',$3::uuid),now(),now())`,
      [user, `${user}@matrix.invalid`, tenant]
    )
    await client.query(
      "INSERT INTO public.user_roles (user_id,tenant_id,role) VALUES ($1,$2,'admin')",
      [user, tenant]
    )
  }
  const results: TableResult[] = []
  for (const t of tables) {
    if (t.relrowsecurity || t.has_tenant) results.push(await checkTable(t))
  }

  // ---- SECURITY DEFINER functions ----
  await asAdmin()
  const funcs = (
    await client.query(
      `SELECT p.oid, format('%I.%I', n.nspname, p.proname) AS qname,
              pg_get_function_identity_arguments(p.oid) AS args,
              p.proconfig, p.proretset, p.prokind::text AS kind,
              pg_get_userbyid(p.proowner) AS owner,
              p.proargnames,
              ARRAY(SELECT format_type(t, NULL) FROM unnest(p.proargtypes::oid[]) WITH ORDINALITY u(t,o) ORDER BY o) AS argtypenames,
              ARRAY(SELECT r FROM unnest(ARRAY['sara_app','authenticated','anon','public']) r
                     WHERE has_function_privilege(r, p.oid, 'EXECUTE')) AS exec_roles,
              p.prorettype::regtype::text AS returns
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE p.prosecdef
        ORDER BY 2, 3`
    )
  ).rows
  const definerResults: Array<Record<string, unknown>> = []
  let definerChecked = 0
  let definerFindings = 0
  for (const f of funcs) {
    if (!f.exec_roles.length) {
      definerResults.push({ function: `${f.qname}(${f.args})`, executable_by: [], finding: null })
      continue
    }
    definerChecked += 1
    const config: string[] = f.proconfig ?? []
    const fixedPath = config.some((c) => c.startsWith('search_path='))
    const findings: string[] = []
    const calls: Array<Record<string, unknown>> = []
    const entry = {
      function: `${f.qname}(${f.args})`,
      owner: f.owner,
      executable_by: f.exec_roles,
      search_path_fixed: fixedPath,
      search_path: config.find((c) => c.startsWith('search_path=')) ?? null,
      calls,
      findings,
    }
    if (!fixedPath) findings.push('search_path not fixed')
    const args = (f.argtypenames as string[]).map((tn, i) => {
      const key = (f.proargnames?.[i] ?? '').replace(/^(p_|target_)/, '').replace(/_id$/, '')
      const id = /user|actor|principal/.test(key) ? userA : (fixtureIds.get(key) ?? tenantA)
      if (tn === 'uuid' || tn === 'text' || tn.startsWith('character'))
        return `${quoteLit(id)}::${tn}`
      if (tn === 'uuid[]') return `ARRAY['${id}']::uuid[]`
      if (/^(smallint|integer|bigint|numeric|real|double precision)$/.test(tn)) return `1::${tn}`
      if (tn === 'boolean') return 'false'
      if (tn.startsWith('timestamp') || tn === 'date') return `now()::${tn}`
      if (tn === 'jsonb' || tn === 'json') return `'{}'::${tn}`
      return `NULL::${tn}`
    })
    // PUBLIC is inherited by the three concrete roles. Triggers have no direct SQL invocation.
    for (const role of ['sara_app', 'authenticated', 'anon']) {
      if (!f.exec_roles.includes(role)) continue
      if (['trigger', 'event_trigger'].includes(f.returns)) {
        calls.push({ role, status: 'trigger only', returns: f.returns })
        continue
      }
      await client.query('SAVEPOINT fn')
      await client.query(`SET LOCAL ROLE ${role}`)
      await ctx(tenantB, userB, 'admin')
      const invocation = `${f.qname}(${args.join(',')})`
      const call = await trySql(
        f.kind === 'p' ? `CALL ${invocation}` : `SELECT to_jsonb(r)::text AS j FROM ${invocation} r`
      )
      await client.query('ROLLBACK TO fn; RELEASE fn')
      if (!call.ok) {
        calls.push({ role, status: 'error', reason: call.error })
        continue
      }
      const ids = [...fixtureIds.values()]
      const hits = call.res.rows.filter((r) => {
        const value = f.kind === 'p' ? JSON.stringify(r) : r.j
        return value && ids.some((id) => value.includes(id))
      })
      calls.push({
        role,
        status: 'returned',
        rows: call.res.rows.length,
        foreign_rows: hits.length,
      })
      if (hits.length)
        findings.push(`${role} received ${hits.length} result(s) containing A's identifiers`)
    }
    if (findings.length) definerFindings += 1
    definerResults.push(entry)
  }

  // ---- grants on tenant tables to PUBLIC / anon ----
  await asAdmin()
  const tenantTables = tables.filter((t) => t.has_tenant)
  const grantResults: Array<Record<string, unknown>> = []
  let grantFindings = 0
  // role_table_grants omits PUBLIC and may omit grants to roles not enabled in the session.
  const grants = (
    await client.query(
      `SELECT format('%I.%I',table_schema,table_name) AS tbl,grantee,privilege_type
       FROM information_schema.role_table_grants WHERE grantee IN ('PUBLIC','anon')
       AND privilege_type IN ('SELECT','INSERT','UPDATE','DELETE','TRUNCATE')`
    )
  ).rows
  for (const t of tenantTables) {
    const r = await client.query(
      `SELECT
         ARRAY(SELECT DISTINCT privilege_type FROM pg_class c, aclexplode(c.relacl) a
                WHERE c.oid = $1::regclass AND a.grantee = 0 AND privilege_type IN ('SELECT','INSERT','UPDATE','DELETE','TRUNCATE')) AS public_privs,
         ARRAY(SELECT p FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE']) p
                WHERE has_table_privilege('anon', $1::regclass, p)) AS anon_table_privs,
         has_any_column_privilege('anon', $1::regclass, 'SELECT,INSERT,UPDATE') AS anon_column_priv,
         has_any_column_privilege('public', $1::regclass, 'SELECT,INSERT,UPDATE') AS public_column_priv`,
      [t.qname]
    )
    const g = r.rows[0]
    const direct = grants.filter((g) => g.tbl === t.qname)
    const hit =
      direct.length > 0 ||
      g.public_privs.length > 0 ||
      g.anon_table_privs.length > 0 ||
      g.anon_column_priv ||
      g.public_column_priv
    if (hit) grantFindings += 1
    grantResults.push({ table: t.qname, direct, ...g, finding: hit })
  }

  await client.query('ROLLBACK')

  const withoutRls = tables
    .filter((t) => !t.relrowsecurity)
    .map((t) => ({
      table: t.qname,
      has_tenant_id: t.has_tenant,
      is_partition: t.relispartition,
      sara_app_has_privilege: t.app_any,
      reason:
        t.comment ??
        (t.qname.startsWith('auth.')
          ? 'Auth service internal table'
          : ['storage.buckets', 'storage.objects'].includes(t.qname)
            ? 'Storage compatibility fixture from test-db/init/99-sara-test-identity.sql'
            : ['public.sara_test_server_identity', 'sara_test_control.server_identity'].includes(
                  t.qname
                )
              ? 'Isolated test server identity marker'
              : t.qname.startsWith('public.sara_legacy_shared_forward_')
                ? 'Historical migration ledger'
                : t.qname === 'public.sara_v1_epoch'
                  ? 'Schema V1 epoch marker'
                  : t.qname.startsWith('sara_migrations.')
                    ? 'Flyway migration history'
                    : 'No documented RLS exception; review required'),
    }))

  const visibleToB = results.filter(
    (r) => (r.read_leak ?? 0) > 0 || (r.update_leak ?? 0) > 0 || (r.delete_leak ?? 0) > 0
  )
  // Only documented shared catalogs and runtime telemetry are global. Indirect tenant
  // tables do not get a free pass just because their tenant_id lives on a parent.
  const globals = new Set(
    tables.filter((t) => !t.has_tenant && t.global_policy).map((t) => t.qname)
  )
  const leakTables = visibleToB.filter((r) => !globals.has(r.table)).map((r) => r.table)
  const globalVisibleTables = visibleToB.filter((r) => globals.has(r.table)).map((r) => r.table)
  const gucTables: Record<string, number> = {}
  for (const r of results)
    if (r.has_tenant_id && r.foreign_guc_rows) gucTables[r.table] = r.foreign_guc_rows

  matrix = {
    database,
    generated_at_utc: new Date().toISOString(),
    rls_tables: rlsTables.length,
    checked: results.filter(
      (r) =>
        rlsTables.some((t) => t.qname === r.table) &&
        (r.status === 'checked' || r.status === 'denied_by_grant')
    ).length,
    denied_by_grant: results.filter((r) => r.status === 'denied_by_grant').length,
    no_test_row: results.filter((r) => r.status === 'no_test_row').length,
    inconclusive: results.filter((r) => r.status === 'inconclusive').length,
    leaks: leakTables.length,
    leak_tables: leakTables,
    global_visible_tables_without_tenant_id: globalVisibleTables,
    tables: results,
    tables_without_rls: withoutRls,
    definer_checked: definerChecked,
    definer_findings: definerFindings,
    definer_results: definerResults,
    grant_checked: tenantTables.length,
    grant_findings: grantFindings,
    grant_results: grantResults,
    foreign_guc_rows: Object.values(gucTables).reduce((a, b) => a + b, 0),
    foreign_guc_tables: gucTables,
  }
  mkdirSync(path.dirname(OUT), { recursive: true })
  const tmp = `${OUT}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(matrix, null, 2))
  renameSync(tmp, OUT)
}, 600_000)

afterAll(async () => {
  await client?.end().catch(() => undefined)
})

describe('cross-tenant matrix (isolated test DB only)', () => {
  it('ran on an isolated test database and wrote the result file', () => {
    expect(matrix.database).toMatch(/test|ci|rehearsal|scratch/i)
    expect(matrix.rls_tables).toBeGreaterThan(0)
  })
  it('F1: no table lets a foreign tenant read, update or delete (as sara_app)', () => {
    expect(matrix.leak_tables).toEqual([])
  })
  it('F3: no SECURITY DEFINER finding and no PUBLIC/anon grant on tenant tables', () => {
    expect(matrix.definer_findings).toBe(0)
    expect(matrix.grant_findings).toBe(0)
  })
  it('F4: sara_app with a foreign tenant GUC sees 0 rows', () => {
    expect(matrix.foreign_guc_rows).toBe(0)
  })
})
