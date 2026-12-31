import { OBJECT_WIKI_PAGE_SCHEMA, type ObjectWikiPage, type WikiItem } from '@sara/contracts'

import type { AtomicUnitEffectiveRollout } from '../../atomic-units/AtomicUnitRolloutService'
import { OBJECT_WIKI_REGENERATION_IDLE } from './ObjectWikiRegenerationQueue'
import type { ObjectWikiPersistedContent } from './ObjectWikiProjectionContracts'

/**
 * Persisted content plus a decision about it, to the page a consumer reads.
 *
 * Split out of `ObjectWikiProjectionService` when the background-regeneration work (ledger issue
 * 0851) pushed that module past the semantic-memory size boundary. It is a real seam rather than a
 * shuffle: everything here is envelope assembly and says nothing about WHETHER a page should be
 * generated -- which, after the ruling, is the only interesting decision the service still makes.
 */

export interface ObjectWikiRevisionReader {
  findLatestRevisionIdsByItemKey(input: {
    readonly tenantId: string
    readonly objectRefId: string
    readonly itemKeys: readonly string[]
  }): Promise<ReadonlyMap<string, string>>
}

export interface ObjectWikiRevisionScope {
  readonly tenantId: string
  readonly objectRefId: string
}

export interface ServeOptions {
  readonly state: ObjectWikiPage['generation']['state']
  readonly in_progress: boolean
  readonly reason: string | null
  /** Human-readable cause carried into `limitations` (the governed decision's own reason text). */
  readonly detail?: string | null
  /** What the background job is doing, and how far the served page is behind. */
  readonly regeneration?: ObjectWikiPage['generation']['regeneration']
}

/** The regeneration block for a page nothing is rewriting and nothing is behind. */
export const SETTLED_REGENERATION: ObjectWikiPage['generation']['regeneration'] = {
  ...OBJECT_WIKI_REGENERATION_IDLE,
  units_newer_than_page: 0,
}

export async function assembleObjectWikiPage(args: {
  readonly revisions: ObjectWikiRevisionReader | undefined
  readonly content: ObjectWikiPersistedContent
  readonly projection: ObjectWikiPage['projection']
  readonly editRollout: AtomicUnitEffectiveRollout
  readonly options: ServeOptions
  readonly scope?: ObjectWikiRevisionScope
}): Promise<ObjectWikiPage> {
  const { content, projection, editRollout, options } = args
  const sections = await withRevisionIds(
    args.revisions,
    content.sections,
    projection ? args.scope : undefined
  )
  // A page that is mid-rewrite takes no actions: the revision would fence against a head whose
  // successor is already being written, and the client would see WIKI_STALE_HEAD instead of an
  // applied edit. Same rule as `stale`, said with its own reason.
  const actionsEnabled =
    projection !== null &&
    editRollout.enabled &&
    (options.state === 'current' || options.state === 'deterministic')
  return {
    schema: OBJECT_WIKI_PAGE_SCHEMA,
    subject: content.subject,
    language: content.language,
    projection,
    summary: content.summary,
    sections,
    coverage: content.coverage,
    generation: {
      state: options.state,
      in_progress: options.in_progress,
      reason: options.reason,
      generated_at: content.generation.generated_at,
      fingerprint: content.generation.fingerprint,
      prompt_version: content.generation.prompt_version,
      renderer_version: content.generation.renderer_version,
      model: content.generation.model,
      llm_items_accepted: content.generation.llm_items_accepted,
      llm_items_dropped: content.generation.llm_items_dropped,
      deterministic_items: content.generation.deterministic_items,
      ...(content.generation.semantic_review
        ? { semantic_review: content.generation.semantic_review }
        : {}),
      regeneration: options.regeneration ?? {
        ...OBJECT_WIKI_REGENERATION_IDLE,
        units_newer_than_page: null,
      },
    },
    actions: {
      enabled: actionsEnabled,
      reason: actionsEnabled
        ? null
        : projection === null
          ? 'NO_PROJECTION'
          : !editRollout.enabled
            ? `WIKI_ACTIONS_${editRollout.state.toUpperCase()}`
            : options.state === 'regenerating'
              ? 'PAGE_REGENERATING'
              : 'PAGE_STALE',
    },
    limitations: [
      ...new Set([
        ...content.limitations,
        ...(options.state === 'disabled' || options.state === 'unavailable'
          ? [`${options.reason ?? options.state.toUpperCase()}`]
          : []),
        ...(options.detail ? [options.detail] : []),
      ]),
    ],
    // Carried, never recomputed: the cut happened in the renderer, over the page's own caveats.
    // The envelope only ever ADDS a serve-time reason to that list, so it can neither cause the
    // truncation nor undo it, and dropping the flag here would make the envelope the silent step.
    ...(content.limitations_truncated ? { limitations_truncated: true as const } : {}),
  }
}

async function withRevisionIds(
  revisions: ObjectWikiRevisionReader | undefined,
  sections: ObjectWikiPage['sections'],
  scope: ObjectWikiRevisionScope | undefined
): Promise<ObjectWikiPage['sections']> {
  if (!scope || !revisions || !scope.tenantId || !scope.objectRefId) return sections
  const itemKeys = [...new Set(sections.flatMap((section) => section.items.map((i) => i.item_key)))]
  let latest: ReadonlyMap<string, string>
  try {
    latest = await revisions.findLatestRevisionIdsByItemKey({ ...scope, itemKeys })
  } catch {
    return sections
  }
  if (latest.size === 0) return sections
  // Spread, never `key: section.key`: a section carries more than its key -- #787 adds `more` for
  // the paging disclosure -- and rebuilding it field by field silently drops whatever this module
  // has not been told about.
  return sections.map((section) => ({
    ...section,
    items: section.items.map(
      (item): WikiItem => ({ ...item, last_revision_id: latest.get(item.item_key) ?? null })
    ),
  }))
}
