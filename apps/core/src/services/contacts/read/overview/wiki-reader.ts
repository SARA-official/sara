import type { ObjectWikiPage } from '@sara/contracts'
import type { OverviewSource } from './types'

/** The two page languages of the object wiki (`WikiLanguage` in `@sara/contracts`). */
export type ContactWikiLanguage = 'de' | 'en'

interface ContactWikiProjectionReader {
  read(input: {
    tenantId: string
    userId: string
    objectType: 'contact'
    objectId: string
    language: ContactWikiLanguage
  }): Promise<ObjectWikiPage>
}

export interface ContactWikiSummary {
  readonly statement: string | null
  readonly generatedAt: string | null
  readonly sourceCount: number
  readonly projectionVersion: string | null
  readonly limitations: readonly string[]
}

export interface ContactWikiReader {
  read(input: {
    tenantId: string
    principalId: string
    contactId: string
    /**
     * The requester's page language. A wiki page exists once per subject AND language, and a read
     * in a language nobody has read yet queues one paid generation of that variant. This read
     * used to ask for `en` unconditionally, so a German reader opening one contact paid for two
     * variants of the same page: `de` for the dossier he was looking at and `en` for this summary
     * (owner constraint 2026-10-08: nothing is generated merely to have a second language).
     * Absent means `en`, the previous behaviour, for callers that have no requester.
     */
    language?: ContactWikiLanguage
  }): Promise<OverviewSource<ContactWikiSummary>>
}

function qualityForPage(page: ObjectWikiPage): 'complete' | 'partial' | 'unknown' {
  if (page.generation.state === 'disabled' || page.generation.state === 'unavailable')
    return 'unknown'
  if (
    !page.coverage.complete ||
    page.generation.state === 'stale' ||
    page.generation.state === 'regenerating'
  )
    return 'partial'
  return 'complete'
}

function sourceWatermark(page: ObjectWikiPage): string | null {
  const observed = page.sections
    .flatMap((section) => section.items.map((item) => item.observed_at))
    .filter((value): value is string => value !== null)
    .sort()
  return observed.at(-1) ?? null
}

export class ObjectWikiContactSummaryReader implements ContactWikiReader {
  constructor(private readonly wiki: ContactWikiProjectionReader | null = null) {}

  async read(input: {
    tenantId: string
    principalId: string
    contactId: string
    language?: ContactWikiLanguage
  }): Promise<OverviewSource<ContactWikiSummary>> {
    try {
      const readInput = {
        tenantId: input.tenantId,
        userId: input.principalId,
        objectType: 'contact' as const,
        objectId: input.contactId,
        language: input.language ?? 'en',
      }
      const page = this.wiki
        ? await this.wiki.read(readInput)
        : await (
            await import('../../../atomic-units/ObjectWikiProjectionRuntime')
          ).readObjectWikiProjection(readInput)
      // The wiki store can hand back a page whose subject is another object (ProjectMem 1213).
      // Such a page must never speak for this contact: the source is then unknown, not empty.
      if (
        page.subject.object_type !== 'contact' ||
        page.subject.object_id.toLowerCase() !== input.contactId.toLowerCase()
      ) {
        return {
          source: 'object_wiki',
          quality: 'unknown',
          reasonCodes: ['wiki_subject_mismatch'],
          generatedAt: null,
          sourceWatermark: null,
          projectionVersion: null,
          data: null,
        }
      }
      const quality = qualityForPage(page)
      return {
        source: 'object_wiki',
        quality,
        reasonCodes:
          quality === 'complete'
            ? []
            : page.limitations.length > 0
              ? page.limitations
              : ['wiki_coverage_incomplete'],
        generatedAt: page.generation.generated_at,
        sourceWatermark: sourceWatermark(page),
        projectionVersion: page.projection
          ? `${page.projection.projection_id}:${page.projection.head_version}`
          : null,
        data: {
          statement: page.summary?.statement ?? null,
          generatedAt: page.generation.generated_at,
          sourceCount: page.coverage.source_count,
          projectionVersion: page.projection
            ? `${page.projection.projection_id}:${page.projection.head_version}`
            : null,
          limitations: page.limitations,
        },
      }
    } catch {
      return {
        source: 'object_wiki',
        quality: 'unknown',
        reasonCodes: ['wiki_unavailable'],
        generatedAt: null,
        sourceWatermark: null,
        projectionVersion: null,
        data: null,
      }
    }
  }
}
