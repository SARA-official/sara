import { createHash, randomUUID } from 'node:crypto'
import { sql, type Selectable, type Transaction, type Updateable } from 'kysely'
import type { CompanyTable, Database } from '../../../config/database'
import { companyService, type CompanyCreateAutomationContext } from '../../CompanyService'
import { AUTO_CONTACT_CREATION_SETTING, admitAutomaticContactCreation, autoContactCreationEnabled } from '../../contacts/auto-create/AutoContactCreationSetting'
import { tenantSettingsService } from '../../TenantSettingsService'
import { TenantAccessService } from '../../TenantAccessService'
import { canWriteContacts } from '../../contacts/identity/access'
import { ContactLifecycleService } from '../../contacts/lifecycle/service'
import { normalizeChannel } from '../../contacts/channels/normalize'
import type { RequestActorContext } from '../../logging/types'
import {
  checkAutoContactExternalSource,
  type AutoContactExternalSource,
} from '../../contacts/auto-create/AutoContactSourcePolicy'

export type AutomaticCompanySource = AutoContactExternalSource

export interface AutomaticCompanyInput {
  tenantId: string
  userId: string
  agentId: string | null
  source: AutomaticCompanySource
  name: string
  website: string
  industry?: string | null
  size?: string | null
  contacts?: Record<string, unknown>
  metadata?: Record<string, unknown>
}

export type AutomaticCompanyResult =
  | { status: 'created' | 'matched'; companyId: string; isActive: boolean }
  | { status: 'disabled' | 'suppressed' | 'invalid'; companyId: null; reason?: string }

class SuppressedCompany extends Error {}
type Company = Selectable<CompanyTable>
const settingKey = AUTO_CONTACT_CREATION_SETTING
const empty = (value: unknown) =>
  value === null || value === undefined || (typeof value === 'string' && !value.trim()) || (Array.isArray(value) && value.length === 0)
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')

/** Exact URL identity: normalize scheme/host/default port with URL, retain path/query identity. */
export function normalizeAutomaticCompanyWebsite(value: string): string | null {
  const raw = value.trim()
  if (raw.includes('://') && !/^https?:\/\//i.test(raw)) return null
  return normalizeChannel('url', /^https?:\/\//i.test(raw) ? raw : `https://${raw}`)
}

async function assertTargetAvailable(
  trx: Transaction<Database>,
  tenantId: string,
  company: Company
) {
  if (company.deleted_at) throw new SuppressedCompany('company_in_trash')
  const blocked = await trx
    .selectFrom('object_ref')
    .select('id')
    .where('tenant_id', '=', tenantId)
    .where('object_type', '=', 'company')
    .where('object_id', '=', company.id)
    .where((eb) => eb.or([eb('deleted_at', 'is not', null), eb('no_ai_usage', '=', true),
      eb('visibility_scope', 'in', ['restricted', 'audit_only'])]))
    .executeTakeFirst()
  if (blocked) throw new SuppressedCompany('company_source_blocked')
}

/** Automatic company writes stay inside CompanyService's one insertion/master-plan/audit path. */
export async function createAutomaticCompany(
  input: AutomaticCompanyInput
): Promise<AutomaticCompanyResult> {
  const name = input.name.trim()
  const website = normalizeAutomaticCompanyWebsite(input.website)
  const rawEmail = typeof input.contacts?.email === 'string' ? input.contacts.email.trim() : ''
  const email = rawEmail ? normalizeChannel('email', rawEmail) : null
  if (!name || !website || !input.source.id.trim() || (rawEmail && !email))
    return { status: 'invalid', companyId: null, reason: 'invalid_company_identity' }
  const setting = await tenantSettingsService.getSetting<boolean | { enabled?: boolean }>(
    input.tenantId,
    settingKey
  )
  if (!autoContactCreationEnabled(setting))
    return { status: 'disabled', companyId: null }
  const observedAt = new Date().toISOString()
  const { evidenceQuote: _privateQuote, ...source } = input.source
  const sourceIdentity = hash([
    source.kind,
    source.id,
    source.runId ?? null,
    source.sourceRef ?? null,
    source.sourceVersion ?? null,
    source.sourceUrl ?? null,
    source.mailSourceHash ?? null,
  ])
  const observation = (value: unknown) => ({
    source,
    agent_id: input.agentId,
    user_id: input.userId,
    observed_at: observedAt,
    value,
  })
  const contacts = { ...input.contacts, ...(email ? { email } : {}) }
  const proposed: Record<string, unknown> = {
    name,
    website,
    industry: input.industry?.trim(),
    size: input.size?.trim(),
    ...Object.fromEntries(
      Object.entries(contacts).map(([key, value]) => [`contacts.${key}`, value])
    ),
    ...Object.fromEntries(
      Object.entries(input.metadata ?? {})
        .filter(
          ([key]) =>
            ![
              'source',
              'created_by_agent_id',
              'automatic_fields',
              'automatic_sources',
              'auto_creation_source',
              'auto_creation_at',
            ].includes(key)
        )
        .map(([key, value]) => [`metadata.${key}`, value])
    ),
  }
  const sourceEntry = {
    source_identity: sourceIdentity,
    source,
    agent_id: input.agentId,
    user_id: input.userId,
    observed_at: observedAt,
  }
  const metadata = {
    ...input.metadata,
    source: source.kind,
    created_by_agent_id: input.agentId,
    auto_creation_source: source,
    auto_creation_at: observedAt,
    automatic_sources: [sourceEntry],
    automatic_fields: Object.fromEntries(
      Object.entries({ ...proposed, is_active: false })
        .filter(([, value]) => !empty(value))
        .map(([key, value]) => [key, observation(value)])
    ),
  }
  const actor: RequestActorContext = {
    traceId: input.source.runId ?? randomUUID(),
    actorType: input.agentId ? 'ai_employee' : 'system',
    actorId: input.agentId ?? input.userId,
    principalUserId: input.userId,
    source: `companies.auto-create:${source.kind}`,
  }
  let status: 'created' | 'matched' = 'created'
  const automation: CompanyCreateAutomationContext = {
    resolveExisting: async (trx) => {
      if (!await admitAutomaticContactCreation(trx, input.tenantId))
        throw new SuppressedCompany('auto_creation_disabled')
      const memberships = await new TenantAccessService({ db: trx }).listMemberships(input.userId)
      const membership = memberships.find((item) => item.tenant_id === input.tenantId)
      if (
        !membership ||
        !canWriteContacts({ tenantRole: membership.role } as Parameters<typeof canWriteContacts>[0])
      )
        throw new SuppressedCompany('writer_forbidden')
      for (const identity of [`url:${website}`, ...(email ? [`email:${email}`] : [])].sort())
        await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`auto-company:${input.tenantId}:${identity}`}, 0))`.execute(
          trx
        )
      const sourcePolicy = await checkAutoContactExternalSource(trx, {
        tenantId: input.tenantId,
        userId: input.userId,
        source: input.source,
        ...(input.source.kind==='mail_candidate'?{company:{name,website}}:{}),
      })
      if (!sourcePolicy.allowed)
        throw new SuppressedCompany(sourcePolicy.reason ?? 'external_source_unavailable')
      if (email) {
        const deleted = await new ContactLifecycleService(trx).deletedAddresses(
          input.tenantId,
          [email],
          trx
        )
        if (deleted.has(email)) throw new SuppressedCompany('address_suppressed')
        const suppressed = await sql<{ blocked: boolean }>`SELECT EXISTS (
          SELECT 1 FROM public.contact_candidate_suppression
          WHERE tenant_id = ${input.tenantId}::uuid AND user_id = ${input.userId}::uuid AND email_norm = ${email} AND active
          UNION ALL
          SELECT 1 FROM public.contact_email_import_candidate
          WHERE tenant_id = ${input.tenantId}::uuid AND user_id = ${input.userId}::uuid AND email_norm = ${email} AND status = 'rejected'
          UNION ALL
          SELECT 1 FROM public.contact_candidate
          WHERE tenant_id = ${input.tenantId}::uuid AND user_id = ${input.userId}::uuid AND email_norm = ${email} AND status = 'rejected'
        ) AS blocked`.execute(trx)
        if (suppressed.rows[0]?.blocked) throw new SuppressedCompany('address_suppressed')
        const match = (
          await sql<Company>`SELECT * FROM public.company
          WHERE tenant_id = ${input.tenantId}::uuid AND lower(trim(contacts->>'email')) = ${email}
          ORDER BY (deleted_at IS NULL) DESC, created_at, id LIMIT 1 FOR UPDATE
        `.execute(trx)
        ).rows[0]
        if (match) {
          await assertTargetAvailable(trx, input.tenantId, match)
          status = 'matched'
          return match
        }
      }
      const url = new URL(website)
      // Narrow by host, then compare complete normalized URLs in memory. This preserves path and
      // query case, and supports legacy bare domains/default ports without a domain-only merge.
      const hosts = [...new Set([url.host, `${url.hostname}:443`, `${url.hostname}:80`])]
      const candidates = (
        await sql<Company>`SELECT * FROM public.company
        WHERE tenant_id = ${input.tenantId}::uuid AND website IS NOT NULL
          AND lower(substring(regexp_replace(trim(website), '^https?://', '', 'i') FROM '^[^/?#]+')) = ANY(${hosts}::text[])
        ORDER BY (deleted_at IS NULL) DESC, created_at, id FOR UPDATE
      `.execute(trx)
      ).rows
      const match = candidates.find(
        (company) =>
          company.website && normalizeAutomaticCompanyWebsite(company.website) === website
      )
      if (!match) return null
      await assertTargetAvailable(trx, input.tenantId, match)
      status = 'matched'
      return match
    },
    enrichExisting: async (trx, company) => {
      const scalar: Updateable<CompanyTable> = {}
      const nextContacts = { ...company.contacts }
      const nextMetadata = { ...company.metadata }
      const provenance = { ...nextMetadata.automatic_fields }
      const sources: Array<Record<string, unknown>> = Array.isArray(nextMetadata.automatic_sources)
        ? [...nextMetadata.automatic_sources]
        : []
      const newSource = !sources.some((entry) => entry.source_identity === sourceIdentity)
      if (newSource) sources.push(sourceEntry)
      let changed = newSource
      for (const [field, value] of Object.entries(proposed)) {
        if (empty(value)) continue
        const separator = field.indexOf('.')
        const container = separator < 0 ? field : field.slice(0, separator)
        const key = separator < 0 ? '' : field.slice(separator + 1)
        const current =
          container === 'contacts'
            ? nextContacts[key!]
            : container === 'metadata'
              ? nextMetadata[key!]
              : company[field as keyof Company]
        if (!empty(current)) continue
        if (container === 'contacts') nextContacts[key!] = value
        else if (container === 'metadata') nextMetadata[key!] = value
        else Object.assign(scalar, { [field]: value })
        provenance[field] = observation(value)
        changed = true
      }
      if (!changed) return { company, changed: false }
      const updated = await trx
        .updateTable('company')
        .set({
          ...scalar,
          contacts: nextContacts,
          metadata: { ...nextMetadata, automatic_sources: sources, automatic_fields: provenance },
          updated_at: new Date(),
        })
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', company.id)
        .returningAll()
        .executeTakeFirstOrThrow()
      return { company: updated, changed: true }
    },
  }
  try {
    const company = await companyService.create(
      {
        tenant_id: input.tenantId,
        name,
        website,
        industry: input.industry?.trim() || null,
        size: input.size?.trim() || null,
        contacts,
        metadata,
      },
      actor,
      automation
    )
    return { status, companyId: company.id, isActive: company.is_active }
  } catch (error) {
    if (error instanceof SuppressedCompany && error.message === 'auto_creation_disabled')
      return { status: 'disabled', companyId: null }
    if (error instanceof SuppressedCompany)
      return { status: 'suppressed', companyId: null, reason: error.message }
    if ((error as { code?: string }).code === 'COMPANY_NAME_EXISTS')
      return { status: 'suppressed', companyId: null, reason: 'company_name_exists' }
    throw error
  }
}
