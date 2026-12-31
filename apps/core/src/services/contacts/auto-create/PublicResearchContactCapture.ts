import { readPublicResearchContactStep, agentSessionScope, getAgentSessionEmployee } from '../../../db/repositories/agentSession'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../../config/database'
import type {
  MemoryCommitEntryResult,
  MemoryCommitProposal,
  MemoryCommitSource,
} from '../../atomic-units/MemoryCommitService'
import type { ChatMemoryPassAuthority } from '../../chat/memory-pass/ChatMemoryPassAuthority'
import { readMemoryPassExternalSource } from '../../chat/memory-pass/ChatMemoryPassExternalSource'
import { parseNameFromDisplayOrEmail } from '../../SentContactIntelligenceService'
import type { NameRoleCache } from '../DisplayNameRoleJudgment'
import { normalizeChannel } from '../channels/normalize'
import { publicResearchSourceRecords } from './PublicResearchSourceRecords'
import { readResearchContactSourceSnapshot } from './ResearchContactSourceBinding'
import type { AutoContactExternalSource } from './AutoContactSourcePolicy'
import type { PublicResearchKnowledgeAttachmentReceipt } from './PublicResearchKnowledgeAttachment'

export interface PublicResearchCaptureReceipt {
  kind: 'contact' | 'company'
  objectId: string | null
  status: 'created' | 'matched' | 'disabled' | 'suppressed' | 'invalid' | 'skipped' | 'error'
  sourceRef: string
  sourceId: string
  runId?: string
  sourceUrl?: string
  sourceVersion?: string
  sourceHash?: string
  knowledge?: PublicResearchKnowledgeAttachmentReceipt
  reason?: string
}

const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
const word = (value: string | undefined) => value !== undefined && /[\p{L}\p{N}]/u.test(value)

/** Typed names must occur literally as a whole name, never as a substring of another name. */
function literalName(quote: string, name: string): boolean {
  let from = 0
  while (from <= quote.length) {
    const at = quote.indexOf(name, from)
    if (at < 0) return false
    if (
      !word(Array.from(quote.slice(0, at)).at(-1)) &&
      !word(Array.from(quote.slice(at + name.length))[0])
    )
      return true
    from = at + name.length
  }
  return false
}
function profileUrl(raw: string): string | null {
  const normalized = normalizeChannel('url', raw)
  if (!normalized) return null
  const url = new URL(normalized)
  return (url.hostname === 'linkedin.com' || url.hostname.endsWith('.linkedin.com')) &&
    /^\/in\/[^/]+\/?$/u.test(url.pathname)
    ? normalized
    : null
}
function quoteUrls(quote: string): string[] {
  return [
    ...new Set(
      (quote.match(/https?:\/\/[^\s<>"\])]+/gu) ?? [])
        .map((url) => url.replace(/[.,;!?]+$/u, ''))
        .map(profileUrl)
        .filter((url): url is string => Boolean(url))
    ),
  ]
}
function companyLink(quote: string, name: string): string | null {
  const urls = new Set<string>()
  for (const match of quote.matchAll(/\[([^\]\r\n]+)\]\(<?(https?:\/\/[^\s)>]+)>?\)/gu)) {
    if (match[1] !== name) continue
    const url = normalizeChannel('url', match[2]!)
    if (url) urls.add(url)
  }
  return urls.size === 1 ? [...urls][0]! : null
}
function onlyEmail(quote: string): string | undefined {
  const emails = [
    ...new Set(
      (quote.match(/[A-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Z0-9.-]+\.[A-Z]{2,}/giu) ?? [])
        .map((email) => normalizeChannel('email', email))
        .filter((email): email is string => Boolean(email))
    ),
  ]
  return emails.length === 1 ? emails[0] : undefined
}

/** Postcommit side effect only: the caller's already persisted memory fact remains successful. */
export async function capturePublicResearchContacts(input: {
  sourceReadDb: Kysely<Database>
  authority: ChatMemoryPassAuthority
  entry: MemoryCommitProposal
  result: MemoryCommitEntryResult
  sources: readonly MemoryCommitSource[]
}): Promise<PublicResearchCaptureReceipt[]> {
  const { entry, result, authority, sourceReadDb } = input
  if (
    entry.kind !== 'fact' ||
    result.kind !== 'fact' ||
    !['person', 'company'].includes(entry.subject.type) ||
    !entry.subject.name?.trim() ||
    !result.unit_id ||
    !['executed', 'executed_no_effect'].includes(result.outcome)
  )
    return []
  const name = entry.subject.name.trim()
  const kind = entry.subject.type === 'person' ? ('contact' as const) : ('company' as const)
  const nameRoleCache: NameRoleCache = new Map()
  const receipts: PublicResearchCaptureReceipt[] = []
  const retain = async (receipt: PublicResearchCaptureReceipt) => {
    if (receipt.objectId && ['created', 'matched'].includes(receipt.status)) {
      try {
        const { attachPublicResearchKnowledge } =
          await import('./PublicResearchKnowledgeAttachment')
        receipt.knowledge = await attachPublicResearchKnowledge({
          tenantId: authority.source.tenantId,
          userId: authority.source.requestedByUserId,
          unitId: result.unit_id!,
          kind: receipt.kind,
          objectId: receipt.objectId,
        })
      } catch {
        receipt.knowledge = {
          unitId: result.unit_id!,
          status: 'error',
          reason: 'knowledge_attachment_failed',
        }
      }
    }
    receipts.push(receipt)
  }
  const seen = new Set<string>()
  for (const reference of entry.sources) {
    const selected = input.sources.find((source) => source.ref === reference.ref)
    const quote = reference.quote
    if (
      !selected ||
      !(
        (selected.type === 'agent_session_step' && selected.role === 'tool') ||
        (selected.type === 'document' && selected.role === 'document')
      ) ||
      !quote ||
      reference.role === 'context' ||
      !result.sources.some(
        (source) =>
          source.type === selected.type && source.id === selected.id && source.quote === quote
      )
    )
      continue
    const key = `${selected.id}:${quote}`
    if (seen.has(key)) continue
    seen.add(key)
    const receipt: PublicResearchCaptureReceipt = {
      kind,
      objectId: null,
      status: 'skipped',
      sourceRef: `${selected.type === 'document' ? 'asset' : 'agent_session_step'}:${selected.id}`,
      sourceId: selected.id,
    }
    try {
      const artifact = await readMemoryPassExternalSource(
        sourceReadDb,
        authority.source,
        selected,
        quote
      )
      let records: Array<{ url?: string; text: string }> = []
      let boundSource: AutoContactExternalSource
      let agentId: string | null = null
      if (selected.type === 'document') {
        if (
          !artifact ||
          artifact.objectType !== 'asset' ||
          artifact.objectId !== selected.id ||
          !artifact.text.includes(quote)
        ) {
          receipts.push({ ...receipt, reason: 'document_source_unavailable' })
          continue
        }
        const version = (
          await sql<{ id: string }>`
          SELECT version.id FROM public.assets asset
          JOIN public.asset_versions version ON version.asset_id = asset.id AND version.version_number = asset.current_version
          WHERE asset.tenant_id = ${authority.source.tenantId}::uuid AND asset.id = ${selected.id}::uuid
            AND asset.deleted_at IS NULL AND asset.no_ai_usage = false
            AND version.status = 'ready' AND version.deleted_at IS NULL
          FOR SHARE OF asset, version
        `.execute(sourceReadDb)
        ).rows[0]
        if (!version) {
          receipts.push({ ...receipt, reason: 'document_current_version_unavailable' })
          continue
        }
        receipt.sourceRef = `asset_version:${version.id}`
        const snapshot = await readResearchContactSourceSnapshot(sourceReadDb, {
          tenantId: authority.source.tenantId,
          userId: authority.source.requestedByUserId,
          sourceRef: receipt.sourceRef,
          quote,
        })
        if (!snapshot) {
          receipts.push({ ...receipt, reason: 'document_quote_not_bound_to_native_source' })
          continue
        }
        receipt.sourceVersion = snapshot.sourceVersion
        receipt.sourceHash = snapshot.sourceHash
        const session = await getAgentSessionEmployee(agentSessionScope(authority.source.tenantId, sourceReadDb), authority.source.sessionId)
        agentId = session?.agent_id ?? null
        boundSource = {
          kind: 'document',
          id: selected.id,
          assetId: selected.id,
          sourceRef: receipt.sourceRef,
          sourceVersion: snapshot.sourceVersion,
          sourceHash: snapshot.sourceHash,
          evidenceQuote: quote,
        }
        // The snapshot proves this exact quote in native document text, never in a report or a synthetic field join.
        records = [{ text: quote }]
      } else {
        if (!artifact || artifact.objectType !== 'chat_run') {
          receipts.push({ ...receipt, reason: 'public_source_unavailable' })
          continue
        }
        receipt.runId = artifact.objectId
        const step = await readPublicResearchContactStep(agentSessionScope(authority.source.tenantId, sourceReadDb), selected.id, authority.source.sessionId)
        const payload = object(step?.input_json)
        const args = payload.arguments ? object(payload.arguments) : payload
        if (
          !step ||
          step.run_id !== artifact.objectId ||
          !(
            ['web_search', 'web_browse', 'web_fetch', 'fetch_url'].includes(step.tool_key) ||
            args.domain === 'web' ||
            args.capability_id === 'sara.web.research'
          )
        ) {
          receipts.push({ ...receipt, reason: 'not_public_web_read' })
          continue
        }
        agentId = step.agent_id
        boundSource = {
          kind: 'research',
          id: selected.id,
          runId: step.run_id,
          sourceRef: receipt.sourceRef,
        }
        records = publicResearchSourceRecords(artifact.text).filter((record) =>
          record.text.includes(quote)
        )
      }
      if (!records.length || !literalName(quote, name)) {
        receipts.push({
          ...receipt,
          reason: records.length ? 'typed_name_not_in_quote' : 'quote_not_in_single_web_record',
        })
        continue
      }
      const candidates = records
        .map((record) => {
          if (kind === 'company') return { record, identity: companyLink(quote, name) }
          const linked = quoteUrls(quote)
          return {
            record,
            identity: profileUrl(record.url ?? '') ?? (linked.length === 1 ? linked[0]! : null),
          }
        })
        .filter((candidate): candidate is typeof candidate & { identity: string } =>
          Boolean(candidate.identity)
        )
      if (
        !candidates.length ||
        new Set(candidates.map((candidate) => candidate.identity)).size !== 1
      ) {
        receipts.push({
          ...receipt,
          reason:
            kind === 'contact'
              ? 'strong_person_identity_missing_or_ambiguous'
              : 'typed_company_link_missing_or_ambiguous',
        })
        continue
      }
      const candidate = candidates[0]!
      if (candidate.record.url) receipt.sourceUrl = candidate.record.url
      const source = {
        ...boundSource,
        ...(candidate.record.url ? { sourceUrl: candidate.record.url } : {}),
      }
      const { autoContactCreator, isNonHumanAutoContactEmail } =
        await import('./AutoContactCreator')
      if (kind === 'company') {
        const created = await autoContactCreator.createCompany({
          tenantId: authority.source.tenantId,
          userId: authority.source.requestedByUserId,
          agentId,
          source,
          name,
          website: candidate.identity,
          ...(onlyEmail(quote) ? { contacts: { email: onlyEmail(quote) } } : {}),
        })
        await retain({
          ...receipt,
          status: created.status,
          objectId: created.companyId,
          ...('reason' in created ? { reason: created.reason } : {}),
        })
      } else {
        const parsed = await parseNameFromDisplayOrEmail({ scope: { tenantId: authority.source.tenantId, userId: authority.source.requestedByUserId }, cache: nameRoleCache, displayName: name, email: '' })
        if (
          parsed.source !== 'display_name' ||
          !parsed.firstName ||
          !parsed.lastName ||
          (parsed.requiresReview && (parsed.reasons?.includes('name_roles_unjudged') || !/^TEST(?:\s|$)/u.test(name)))
        ) {
          receipts.push({ ...receipt, reason: 'typed_person_name_requires_review' })
          continue
        }
        const created = await autoContactCreator.create({
          tenantId: authority.source.tenantId,
          userId: authority.source.requestedByUserId,
          agentId,
          source,
          firstName: parsed.firstName,
          lastName: parsed.lastName,
          titleBefore: parsed.titleBefore,
          titleAfter: parsed.titleAfter,
          linkedinUrl: candidate.identity,
          email:
            onlyEmail(quote) && !isNonHumanAutoContactEmail(onlyEmail(quote)!)
              ? onlyEmail(quote)
              : undefined,
        })
        await retain({
          ...receipt,
          status: created.status,
          objectId: created.contactId,
          ...('reason' in created ? { reason: created.reason } : {}),
        })
      }
    } catch {
      receipts.push({ ...receipt, status: 'error', reason: 'public_research_capture_failed' })
    }
  }
  return receipts
}
