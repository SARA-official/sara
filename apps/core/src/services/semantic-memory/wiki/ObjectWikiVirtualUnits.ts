import type { WikiVirtualSource } from '@sara/contracts'

import { getVirtualUnitProviderRegistration } from '../registries/VirtualUnitProviderRegistry'
import {
  readObjectWikiContext,
  wikiOmission,
  type ObjectWikiContextReadPort,
  type ObjectWikiReadContext,
  type ObjectWikiReadInput,
} from './ObjectWikiInputAssembler'
import {
  NO_PARTICIPANT_THREADS,
  type ObjectWikiParticipantThreads,
} from './ObjectWikiParticipation'
import type { ObjectWikiSubject } from './ObjectWikiProjectionContracts'

/**
 * Virtual unit supply for the object wiki (Wave-1 spec §12.1/§12.2, plan item AU6.initiative-wiki).
 *
 * The AU4 context read is the page's only stored supply, and it is thread fan-in: a contact page
 * is fed by the threads the contact took part in. An initiative has no thread link, so an
 * initiative page had nothing to admit — the family was wired end to end and zero pages existed
 * (measured 2026-09-06). A virtual-unit provider closes that: it computes units from the
 * canonical tables on read and hands them over in the SAME shape the AU4 read returns, so
 * admission, budget, citation and rendering run unchanged in `buildObjectWikiInput`.
 *
 * The seam is the read context, not the renderer: this module reads the stored context and the
 * provider side by side, merges the unit lists, and discloses the provider in
 * `coverage.virtual_sources`. A provider that fails to read is a NAMED omission
 * (`virtual_units_unavailable`, which makes the page incomplete) plus an `unavailable` source entry
 * — never a silent empty page, never an error message on the page.
 *
 * Which object types have a provider is decided by `VirtualUnitProviderRegistry`: only an
 * `enabled` registration is consulted. Contact stays `reserved_disabled` and takes the plain read.
 */

export interface ObjectWikiVirtualUnitReadInput {
  readonly tenantId: string
  readonly userId: string
  readonly subject: ObjectWikiSubject
  readonly language: ObjectWikiReadInput['language']
}

export interface ObjectWikiVirtualUnitProviderResult {
  readonly units: ObjectWikiReadContext['units']
  /** Spec fields the provider looked for and could not supply, each with a reason. */
  readonly absent: ReadonlyArray<WikiVirtualSource['absent'][number]>
  readonly limitations: readonly string[]
}

/** Structural port; the production providers live in `atomic-units/` and never import this module. */
export interface ObjectWikiVirtualUnitProvider {
  readonly provider_key: string
  read(input: ObjectWikiVirtualUnitReadInput): Promise<ObjectWikiVirtualUnitProviderResult>
}

export type ObjectWikiVirtualUnitProviders = ReadonlyMap<string, ObjectWikiVirtualUnitProvider>

export interface ObjectWikiVirtualUnitDependencies {
  readonly contextRead: ObjectWikiContextReadPort
  readonly virtualUnits?: ObjectWikiVirtualUnitProviders
  /** Observability hook for a failed provider read; the page itself only ever sees the omission. */
  readonly onVirtualUnitError?: (error: unknown, providerKey: string) => void
}

export const WIKI_VIRTUAL_SOURCE_NOT_WIRED = 'PROVIDER_NOT_WIRED' as const
export const WIKI_VIRTUAL_SOURCE_READ_FAILED = 'PROVIDER_READ_FAILED' as const

/**
 * The stored AU4 read plus, for a subject whose registry entry is `enabled`, the virtual-unit
 * provider read. Both run in parallel; a provider failure never fails the stored read.
 */
export async function readObjectWikiContextWithVirtualUnits(
  deps: ObjectWikiVirtualUnitDependencies,
  input: ObjectWikiReadInput,
  subject: ObjectWikiSubject,
  participantThreads: ObjectWikiParticipantThreads = NO_PARTICIPANT_THREADS
): Promise<ObjectWikiReadContext> {
  const registration = getVirtualUnitProviderRegistration(subject.object_type)
  if (!registration || registration.state !== 'enabled') {
    return readObjectWikiContext(deps.contextRead, input, subject, participantThreads)
  }
  const provider = deps.virtualUnits?.get(registration.provider_key) ?? null
  const [stored, virtual] = await Promise.all([
    readObjectWikiContext(deps.contextRead, input, subject, participantThreads),
    readVirtualUnits(deps, provider, registration.provider_key, input, subject),
  ])
  return {
    units: [...stored.units, ...virtual.units],
    omitted: [...stored.omitted, ...virtual.omitted],
    limitations: [...new Set([...stored.limitations, ...virtual.limitations])],
    // The virtual provider supplies units, not threads, so it never moves the thread census.
    participation: stored.participation,
    virtual_sources: [virtual.source],
  }
}

async function readVirtualUnits(
  deps: ObjectWikiVirtualUnitDependencies,
  provider: ObjectWikiVirtualUnitProvider | null,
  providerKey: string,
  input: ObjectWikiReadInput,
  subject: ObjectWikiSubject
): Promise<{
  readonly units: ObjectWikiReadContext['units']
  readonly omitted: ObjectWikiReadContext['omitted']
  readonly limitations: readonly string[]
  readonly source: WikiVirtualSource
}> {
  const unavailable = (reason: string) => ({
    units: [],
    // The subject's own ref names what could not be read; the count is the one provider.
    omitted: [
      wikiOmission('virtual_units_unavailable', { thread_ids: [subject.object_ref_id] }, 1),
    ],
    limitations: [],
    source: {
      provider_key: providerKey,
      object_type: subject.object_type,
      status: 'unavailable' as const,
      unit_count: 0,
      absent: [],
      reason,
    },
  })
  if (!provider) return unavailable(WIKI_VIRTUAL_SOURCE_NOT_WIRED)
  try {
    const result = await provider.read({
      tenantId: input.tenantId,
      userId: input.userId,
      subject,
      language: input.language,
    })
    return {
      units: result.units,
      omitted: [],
      limitations: result.limitations,
      source: {
        provider_key: providerKey,
        object_type: subject.object_type,
        status: 'read',
        unit_count: result.units.length,
        absent: [...result.absent],
      },
    }
  } catch (error) {
    deps.onVirtualUnitError?.(error, providerKey)
    return unavailable(WIKI_VIRTUAL_SOURCE_READ_FAILED)
  }
}
