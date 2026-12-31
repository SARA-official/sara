import type { WikiLanguage, WikiSourceCitation } from '@sara/contracts'
import { sql, type Kysely } from 'kysely'

import type { ObjectWikiInputSource } from './ObjectWikiProjectionContracts'

/** Header identity for read-time narrative selection; never part of the public citation wire. */
export interface ObjectWikiResolvedSourceCitation extends WikiSourceCitation {
  readonly source_author_address?: string | null
}

/**
 * Turns lineage source references into human-readable citations ("Chat · Nora Sonntag follow-up ·
 * 29 Jul 2026 16:00") with an in-app link when the source has a page. Every lookup is best-effort:
 * a failed or unsupported lookup falls back to the type label and a short id, never to a missing
 * citation, because a citation is machine-carried evidence the page must not drop.
 */
export interface ObjectWikiSourceCitationResolver {
  resolve(input: {
    readonly tenantId: string
    readonly language: WikiLanguage
    readonly sources: readonly ObjectWikiInputSource[]
  }): Promise<ReadonlyMap<string, ObjectWikiResolvedSourceCitation>>
}

const TYPE_LABELS: Readonly<Record<string, Readonly<Record<WikiLanguage, string>>>> = {
  chat_thread: { en: 'Chat', de: 'Chat' },
  chat_message: { en: 'Chat message', de: 'Chat-Nachricht' },
  chat_turn: { en: 'Chat turn', de: 'Chat-Zug' },
  email_message: { en: 'E-Mail', de: 'E-Mail' },
  email_thread: { en: 'E-Mail thread', de: 'E-Mail-Verlauf' },
  email_attachment: { en: 'Attachment', de: 'Anhang' },
  asset: { en: 'Document', de: 'Dokument' },
  document: { en: 'Document', de: 'Dokument' },
  contact: { en: 'Contact', de: 'Kontakt' },
  initiative: { en: 'Initiative', de: 'Initiative' },
  // Cited by the initiative virtual-unit supply (AU6.initiative-wiki): a goal or deliverable row
  // names the canonical record the fact came from, never the provider key or a fingerprint.
  initiative_goal: { en: 'Initiative goal', de: 'Initiativen-Ziel' },
  initiative_deliverable: { en: 'Initiative deliverable', de: 'Initiativen-Lieferobjekt' },
  task: { en: 'Task', de: 'Aufgabe' },
  object_wiki_revision: { en: 'Wiki edit', de: 'Wiki-Änderung' },
}

/** Existing mail-detail route also used by file/mail evidence links (10.40). */
export function wikiMailSourceHref(messageId: string): string {
  return `/emails?message=${encodeURIComponent(messageId)}&timeframe=all`
}

interface ResolvedTitle {
  readonly title: string | null
  readonly href: string | null
  readonly observedAt?: string | null
  readonly sourceAuthorAddress?: string | null
}

type SourceDatabase = Record<string, Record<string, unknown>>

export class KyselyObjectWikiSourceCitationResolver implements ObjectWikiSourceCitationResolver {
  constructor(private readonly db: Kysely<SourceDatabase>) {}

  async resolve(input: {
    readonly tenantId: string
    readonly language: WikiLanguage
    readonly sources: readonly ObjectWikiInputSource[]
  }): Promise<ReadonlyMap<string, ObjectWikiResolvedSourceCitation>> {
    const byType = new Map<string, Set<string>>()
    for (const source of input.sources) {
      const ids = byType.get(source.object_type) ?? new Set<string>()
      ids.add(source.object_id)
      byType.set(source.object_type, ids)
    }
    const titles = new Map<string, ResolvedTitle>()
    await Promise.all(
      [...byType.entries()].map(async ([objectType, ids]) => {
        const resolved = await this.lookup(input.tenantId, objectType, [...ids])
        for (const [objectId, title] of resolved) titles.set(`${objectType}:${objectId}`, title)
      })
    )

    // Retained knowledge keeps its lineage even when account mail is no longer readable.
    const mailIds = input.sources.filter(source =>
      ['email_message', 'email_thread', 'email_attachment'].includes(source.object_type) && isUuid(source.object_id))
      .map(source => source.object_id)
    const removed = mailIds.length ? await sql<{ ref: string; archived_at: string }>`
      SELECT object_type || ':' || object_id::text AS ref,
        privacy_flags -> 'mail_account_archive' ->> 'archived_at' AS archived_at
      FROM public.object_ref WHERE tenant_id = ${input.tenantId}::uuid
        AND object_id = ANY(${mailIds}::uuid[])
        AND object_type IN ('email_message', 'email_thread', 'email_attachment')
        AND privacy_flags ? 'mail_account_archive'
    `.execute(this.db) : { rows: [] }
    const removedAt = new Map(removed.rows.map(row => [row.ref, row.archived_at]))
    const assetIds = input.sources.filter(source => source.object_type === 'asset' && isUuid(source.object_id))
      .map(source => source.object_id)
    if (assetIds.length) {
      const removedAssets = await sql<{ ref: string; archived_at: string }>`
        SELECT 'asset:' || attachment.asset_id::text AS ref,
          min(account.capabilities->'mail_archive'->>'archived_at') AS archived_at
        FROM public.email_attachment attachment
        JOIN public.integration_account account ON account.tenant_id=attachment.tenant_id
          AND account.id=attachment.source_account_id AND account.user_id=attachment.user_id
        WHERE attachment.tenant_id=${input.tenantId}::uuid AND attachment.asset_id=ANY(${assetIds}::uuid[])
        GROUP BY attachment.asset_id
        HAVING bool_and(COALESCE(account.capabilities,'{}'::jsonb) ? 'mail_archive')
      `.execute(this.db)
      for (const row of removedAssets.rows) removedAt.set(row.ref, row.archived_at)
    }
    const citations = new Map<string, ObjectWikiResolvedSourceCitation>()
    for (const source of input.sources) {
      if (citations.has(source.source_ref)) continue
      const resolved = titles.get(source.source_ref)
      const removalDate = removedAt.get(source.source_ref)
      const observedAt = resolved?.observedAt !== undefined ? resolved.observedAt : source.observed_at
      citations.set(source.source_ref, {
        source_ref: source.source_ref,
        object_type: source.object_type,
        label: removalDate ? removedSourceLabel(source.object_type, removalDate, input.language) : formatCitationLabel({
          objectType: source.object_type,
          title: resolved?.title ?? null,
          objectId: source.object_id,
          observedAt,
          language: input.language,
        }),
        observed_at: observedAt,
        href: removalDate ? null : resolved?.href ?? null,
        ...(resolved?.sourceAuthorAddress
          ? { source_author_address: resolved.sourceAuthorAddress } : {}),
      })
    }
    return citations
  }

  private async lookup(
    tenantId: string,
    objectType: string,
    ids: readonly string[]
  ): Promise<ReadonlyMap<string, ResolvedTitle>> {
    const uuids = ids.filter(isUuid)
    if (uuids.length === 0) return new Map()
    try {
      switch (objectType) {
        case 'chat_thread': {
          const result = await sql<{ id: string; title: string | null }>`
            SELECT id::text AS id, title FROM public.chat_threads
            WHERE tenant_id = ${tenantId}::uuid AND id = ANY(${uuids}::uuid[])
          `.execute(this.db)
          return new Map(
            result.rows.map((row) => [
              row.id,
              { title: row.title, href: `/chat?conversation=${row.id}` },
            ])
          )
        }
        case 'email_message': {
          const result = await sql<{
            id: string
            subject: string | null
            from_name: string | null
            from_email_norm: string | null
            correspondence_at: Date | string | null
          }>`
            SELECT id::text AS id, subject, from_name, from_email_norm,
              coalesce(sent_at, received_at) AS correspondence_at FROM public.email_message
            WHERE tenant_id = ${tenantId}::uuid AND id = ANY(${uuids}::uuid[])
          `.execute(this.db)
          return new Map(
            result.rows.map((row) => [
              row.id,
              {
                title: [row.subject, row.from_name ?? row.from_email_norm]
                  .filter(Boolean)
                  .join(' · '),
                href: wikiMailSourceHref(row.id),
                sourceAuthorAddress: row.from_email_norm,
                // Source registration time can be months later than the actual correspondence.
                observedAt: row.correspondence_at === null
                  ? null : new Date(row.correspondence_at).toISOString(),
              },
            ])
          )
        }
        case 'contact': {
          const result = await sql<{
            id: string
            first_name: string | null
            last_name: string | null
          }>`
            SELECT id::text AS id, first_name, last_name FROM public.contact
            WHERE tenant_id = ${tenantId}::uuid AND id = ANY(${uuids}::uuid[])
          `.execute(this.db)
          return new Map(
            result.rows.map((row) => [
              row.id,
              {
                title: [row.first_name, row.last_name].filter(Boolean).join(' ') || null,
                href: `/contacts/${row.id}`,
              },
            ])
          )
        }
        case 'initiative': {
          const result = await sql<{ id: string; name: string | null; hat_id: string | null }>`
            SELECT id::text AS id, name, hat_id::text AS hat_id FROM public.initiative
            WHERE tenant_id = ${tenantId}::uuid AND id = ANY(${uuids}::uuid[])
          `.execute(this.db)
          return new Map(
            result.rows.map((row) => [
              row.id,
              {
                title: row.name,
                href: row.hat_id ? `/hats/${row.hat_id}/initiatives/${row.id}` : null,
              },
            ])
          )
        }
        case 'initiative_goal':
        case 'initiative_deliverable': {
          // Both child tables carry `initiative_id`; the page link is the parent initiative's.
          const table =
            objectType === 'initiative_goal'
              ? sql.raw('public.initiative_goal')
              : sql.raw('public.initiative_deliverable')
          const result = await sql<{
            id: string
            title: string | null
            initiative_id: string
            hat_id: string | null
          }>`
            SELECT child.id::text AS id, child.title, child.initiative_id::text AS initiative_id,
              parent.hat_id::text AS hat_id
            FROM ${table} AS child
            JOIN public.initiative AS parent ON parent.id = child.initiative_id
            WHERE child.tenant_id = ${tenantId}::uuid AND child.id = ANY(${uuids}::uuid[])
          `.execute(this.db)
          return new Map(
            result.rows.map((row) => [
              row.id,
              {
                title: row.title,
                href: row.hat_id ? `/hats/${row.hat_id}/initiatives/${row.initiative_id}` : null,
              },
            ])
          )
        }
        default:
          return new Map()
      }
    } catch {
      // A citation is never dropped for a failed title lookup; the fallback label still names it.
      return new Map()
    }
  }
}

export function formatCitationLabel(input: {
  readonly objectType: string
  readonly title: string | null
  readonly objectId: string
  readonly observedAt: string | null
  readonly language: WikiLanguage
}): string {
  const typeLabel = TYPE_LABELS[input.objectType]?.[input.language] ?? input.objectType
  const title = input.title?.trim() || input.objectId.slice(0, 8)
  const timestamp = formatCitationTimestamp(input.observedAt, input.language)
  return [typeLabel, title, timestamp].filter(Boolean).join(' · ')
}

/** `29 Jul 2026 16:00` / `29. Juli 2026 16:00`, Vienna time; deterministic for a fixed instant. */
export function formatCitationTimestamp(iso: string | null, language: WikiLanguage): string {
  if (!iso) return ''
  const time = Date.parse(iso)
  if (!Number.isFinite(time)) return ''
  const parts = new Intl.DateTimeFormat(language === 'de' ? 'de-AT' : 'en-GB', {
    timeZone: 'Europe/Vienna',
    day: 'numeric',
    month: language === 'de' ? 'long' : 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(new Date(time))
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((entry) => entry.type === type)?.value ?? ''
  const day = language === 'de' ? `${part('day')}.` : part('day')
  return `${day} ${part('month')} ${part('year')} ${part('hour')}:${part('minute')}`
}

function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(value)
}

const REMOVED_SOURCE_TEXT = {
  en: 'Source removed on {date} (account disconnected)',
  de: 'Quelle entfernt am {date} (Konto getrennt)',
} as const

function removedSourceLabel(objectType: string, removedAt: string, language: WikiLanguage): string {
  return [TYPE_LABELS[objectType]?.[language] ?? objectType,
    REMOVED_SOURCE_TEXT[language].replace('{date}', formatCitationTimestamp(removedAt, language))].join(' · ')
}
