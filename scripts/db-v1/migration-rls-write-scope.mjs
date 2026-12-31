// Detector for one defect class that cost a shared-cluster apply attempt on 2026-09-21, and that
// no from-zero rehearsal can ever show.
//
// The shape. A migration writes to a table that is already FORCE ROW LEVEL SECURITY. Flyway runs
// every statement as `sara_migration_admin` (flyway.initSql, scripts/db-v1/flyway.conf), and FORCE
// subjects even the table owner to its policies. If no policy admits that role, every row is
// refused with SQLSTATE 42501 -- but only if the statement actually produces rows. A seed driven
// by `SELECT ... FROM public.tenant` produces none on a database with no tenants, so the write is
// a silent success on every CI build and a hard failure on any cluster with data.
//
// Measured instance: V20260921190000__brd3_01_entity_registry_v1.sql seeded
// `public.entity_type_definition`, which `database/schema-v1/schema.sql` already ships with
// ENABLE + FORCE and a single `sara_app`-only policy. `Fresh Schema V1 on isolated PostgreSQL`
// passed it every time; the shared cluster, with 45 tenants and 495 existing rows, refused it at
// `migrationsExecuted: 0`.
//
// The two legitimate remedies, both already used in this repository, are what this scanner
// accepts -- it deliberately does not prefer one:
//
//   * Lift FORCE for the duration of the administrative write and restore it immediately
//     (`ALTER TABLE ... NO FORCE ROW LEVEL SECURITY` ... `... FORCE ROW LEVEL SECURITY`). Right
//     for a one-shot seed, because it leaves no standing privilege behind. Used for
//     `public.tenant` and `public.entity_type_definition` in the BRD3 slices.
//   * Give the migration role a policy (`CREATE POLICY ... TO sara_migration_admin`). Right when
//     the role needs standing access at runtime too. Used by
//     V20260919220000__object_projection_identity_v2.sql for `object_projection_head` and
//     `object_projection_transition`, which is why that migration is correct and this scanner must
//     not flag it. Measured on the cluster: both tables carry `semantic_payload_owner_*` policies
//     naming `sara_migration_admin`.
//
// Order is the whole discriminator, and getting it wrong manufactures defects. A table the
// migration CREATES and forces later in the same file is not forced at the moment it is seeded, so
// seeding it is correct. Measured while building this: an ordering-blind version flagged
// `contact_retention_schedule` (V20260917221600), `agent_subprocess_budget_policy`
// (V20260921011000) and `entity_field_definition` (slice 02) -- all three create the table and
// force it further down, and none is shipped forced by the baseline. The real rule is therefore
// "forced at the line of the write", evaluated over the baseline first, then migrations in version
// order, then line by line inside the file.
//
// Writes inside a function body are NOT migration-time writes -- the body runs later, as whoever
// fires the trigger, which for these tables is `sara_app` and has its own policy. Flagging them is
// how a scanner manufactures a defect, so dollar-quoted `CREATE FUNCTION` bodies are skipped.
// `DO` blocks are not skipped: those do execute during the migration.

const FORCE_RE =
  /ALTER\s+TABLE\s+(?:ONLY\s+)?"?public"?\."?([a-z_][a-z0-9_]*)"?\s+FORCE\s+ROW\s+LEVEL\s+SECURITY/iu
const NO_FORCE_RE =
  /ALTER\s+TABLE\s+(?:ONLY\s+)?"?public"?\."?([a-z_][a-z0-9_]*)"?\s+NO\s+FORCE\s+ROW\s+LEVEL\s+SECURITY/iu
const WRITE_RE = /\b(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+"?public"?\."?([a-z_][a-z0-9_]*)"?/iu
const POLICY_RE =
  /CREATE\s+POLICY\s+[a-z_][a-z0-9_]*\s+ON\s+"?public"?\."?([a-z_][a-z0-9_]*)"?[\s\S]*?\bTO\s+"?sara_migration_admin"?/giu
const FUNCTION_RE = /CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\b/iu
const DOLLAR_TAG_RE = /\$([a-z_][a-z0-9_]*)?\$/giu

export const MIGRATION_ROLE = 'sara_migration_admin'

const stripComment = (line) => line.replace(/--.*$/u, '')

/**
 * Forced-table state as it evolves, in execution order. Returns the set of tables already forced
 * when each migration starts -- the baseline runs first, then migrations in the order given.
 */
export const buildForcedTimeline = ({ baselineSql, migrationSqls }) => {
  const forced = new Set()
  const applyFile = (sql) => {
    for (const rawLine of sql.split('\n')) {
      const line = stripComment(rawLine)
      const noForce = NO_FORCE_RE.exec(line)
      if (noForce) {
        forced.delete(noForce[1])
        continue
      }
      const force = FORCE_RE.exec(line)
      if (force) forced.add(force[1])
    }
  }
  applyFile(baselineSql)
  const timeline = []
  for (const sql of migrationSqls) {
    timeline.push(new Set(forced))
    applyFile(sql)
  }
  return { timeline, final: forced }
}

/** Tables where some policy names the migration role, i.e. the second legitimate remedy. */
export const collectMigrationRolePolicies = (sqlTexts) => {
  const policied = new Set()
  for (const sql of sqlTexts) {
    POLICY_RE.lastIndex = 0
    for (const match of sql.matchAll(POLICY_RE)) policied.add(match[1])
  }
  return policied
}

/**
 * Line-accurate scan of one migration. `forcedAtStart` is the set of tables already forced when
 * this file begins; FORCE/NO FORCE statements inside the file move that state as they are read, so
 * a table this migration creates and forces further down is correctly not forced at its seed.
 * Returns a finding per migration-time write to a table forced at that line, with neither a NO
 * FORCE bracket open nor a policy admitting the migration role.
 */
export const scanMigration = (sql, { forcedAtStart, policied, file = '<sql>' } = {}) => {
  const findings = []
  const forced = new Set(forcedAtStart ?? [])
  let functionBodyTag = null
  let pendingFunction = false

  sql.split('\n').forEach((rawLine, index) => {
    const line = stripComment(rawLine)

    if (functionBodyTag !== null) {
      // Inside a function body: the only thing that matters is finding its closing tag.
      DOLLAR_TAG_RE.lastIndex = 0
      for (const tag of line.matchAll(DOLLAR_TAG_RE)) {
        if ((tag[1] ?? '') === functionBodyTag) {
          functionBodyTag = null
          break
        }
      }
      return
    }

    if (FUNCTION_RE.test(line)) pendingFunction = true

    if (pendingFunction) {
      DOLLAR_TAG_RE.lastIndex = 0
      const tags = [...line.matchAll(DOLLAR_TAG_RE)]
      if (tags.length === 1) {
        functionBodyTag = tags[0][1] ?? ''
        pendingFunction = false
        return
      }
      if (tags.length > 1) pendingFunction = false // opened and closed on one line
    }

    const noForce = NO_FORCE_RE.exec(line)
    if (noForce) {
      forced.delete(noForce[1])
      return
    }
    const reForce = FORCE_RE.exec(line)
    if (reForce) {
      forced.add(reForce[1])
      return
    }

    const write = WRITE_RE.exec(line)
    if (!write) return
    const table = write[1]
    if (!forced.has(table)) return
    if (policied.has(table)) return
    findings.push({ file, line: index + 1, table, statement: line.trim() })
  })

  return findings
}

export const describeFinding = (finding) =>
  `${finding.file}:${finding.line} writes public.${finding.table}, which is FORCE ROW LEVEL ` +
  `SECURITY, with neither a NO FORCE bracket open nor a policy admitting ${MIGRATION_ROLE}. ` +
  `Flyway runs as ${MIGRATION_ROLE}; this succeeds only while the statement matches zero rows.`
