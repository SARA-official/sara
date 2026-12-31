'use client'

import { useCallback, useMemo, useRef, useState } from 'react'

import {
  BoardMoveApiRequestError,
  type BoardMoveDenialReason,
  type BoardMoveRequest,
  type BoardMoveViewKind,
  moveBoardItem,
} from '@/lib/api/board-move'

import type { KanbanPlacement } from './boardKanbanModel'

/**
 * BRD-M07 — the move command controller behind the Kanban's "Move to…" action.
 *
 * It owns exactly three things: the optimistic placement of a card while its move is in flight,
 * the idempotency key of each attempt, and the one announcement a move produces. It never edits
 * lane numbers: after every settled move it asks its caller to re-read the query (`onSettled`), so
 * the lanes' counts and totals come back from the server. A drag layer (dnd-kit) later calls the
 * same `requestMove` with the drop target; nothing here depends on how the move was chosen.
 */

/** Where a move can go, and the versions it must present. Absent: moving is disabled. */
export interface KanbanMoveSource {
  readonly boardId: string
  readonly viewId: string
  readonly viewKind: BoardMoveViewKind
  /** Legacy view: positions `order_version`; saved view: its revision. */
  readonly orderVersion: string
  /**
   * The field key the addressed view groups by. A wire group key is `<field_key>:<lane key>`, and
   * it is the view's grouping that Core compares, not whatever the ad-hoc query grouped by.
   */
  readonly groupFieldKey: string
  /** Saved custom select field; null for native Task status/priority. */
  readonly customFieldId?: string | null
  /** The Board membership and its version for a loaded card, or `null` when unknown. */
  readonly subjectFor: (objectRefId: string) => {
    readonly membershipId: string
    readonly objectVersion: string
    readonly cellToken?: { readonly value_id: string; readonly value_revision: string } | null
  } | null
}

export interface KanbanMoveCommand {
  readonly objectRefId: string
  readonly sourceLaneKey: string | null
  readonly targetLaneKey: string | null
  /** Legacy manual views only; saved views are query-sorted and always append. */
  readonly beforeObjectRefId: string | null
}

export type KanbanMoveOutcome =
  | { readonly status: 'moved'; readonly command: KanbanMoveCommand }
  | {
      readonly status: 'failed'
      readonly command: KanbanMoveCommand
      readonly error: BoardMoveApiRequestError
    }
  /** The command could not be sent: no source, or no membership for the card or its anchor. */
  | { readonly status: 'not_sent'; readonly command: KanbanMoveCommand }

export interface KanbanMoveAnnouncement {
  /** Increments per announcement, so the same text announced twice is still a new message. */
  readonly id: number
  readonly message: string
  readonly status?: KanbanMoveOutcome['status']
}

export interface UseBoardKanbanMovesOptions {
  readonly source: KanbanMoveSource | null
  /**
   * Identity of what moves address (Board, view, grouping). When it changes, every spent or unspent
   * key, version override, denial and placement belongs to the old identity and is dropped.
   */
  readonly resetKey: string
  /** Re-read the query. Called once after every move that reached the server. */
  readonly onSettled: () => void
  /** The one sentence announced for an outcome. */
  readonly describe: (outcome: KanbanMoveOutcome) => string
  /** Idempotency key factory; injectable for tests. */
  readonly mintIdempotencyKey?: () => string
}

export interface BoardKanbanMoves {
  /** Optimistic placements to show over the server model. */
  readonly placements: ReadonlyMap<string, KanbanPlacement>
  readonly pendingObjectRefIds: ReadonlySet<string>
  readonly announcement: KanbanMoveAnnouncement | null
  /** A capability refusal Core returned; moving stays disabled for this view until reload. */
  readonly denial: BoardMoveDenialReason | null
  readonly requestMove: (command: KanbanMoveCommand) => Promise<KanbanMoveOutcome>
  /** Drop settled placements once a fresh read has arrived. */
  readonly reconcile: () => void
}

interface PlacementEntry extends KanbanPlacement {
  readonly settled: boolean
}

function defaultMintKey(): string {
  return `board-move-${globalThis.crypto.randomUUID()}`
}

/** The wire group key of a lane. */
export function boardMoveGroupKey(groupFieldKey: string, laneKey: string | null): string {
  return `${groupFieldKey}:${laneKey ?? ''}`
}

/**
 * A version a move returned applies only while the caller still reports the version it replaced;
 * once a fresh read reports anything else, the read is newer and wins.
 */
function newerVersion(
  override: { readonly base: string; readonly value: string } | undefined,
  current: string
): string {
  return override && override.base === current ? override.value : current
}

/** A move's identity without its key: the same user intent maps to the same fingerprint. */
function fingerprint(request: Omit<BoardMoveRequest, 'idempotency_key'>): string {
  return JSON.stringify([
    request.membership_id,
    request.expected_source_group_key,
    request.target_group_key,
    request.before_membership_id,
    request.after_membership_id,
    request.expected_object_version,
    request.expected_order_version,
    request.expected_cell_token,
  ])
}

export function useBoardKanbanMoves({
  source,
  resetKey,
  onSettled,
  describe,
  mintIdempotencyKey = defaultMintKey,
}: UseBoardKanbanMovesOptions): BoardKanbanMoves {
  const [placementEntries, setPlacementEntries] = useState<ReadonlyMap<string, PlacementEntry>>(
    () => new Map()
  )
  const [announcement, setAnnouncement] = useState<KanbanMoveAnnouncement | null>(null)
  const [denial, setDenial] = useState<BoardMoveDenialReason | null>(null)
  const announcementId = useRef(0)
  /** Unspent keys per intent: reused only after a network failure, where the outcome is unknown. */
  const keys = useRef(new Map<string, string>())
  /** Versions a successful move returned, newer than the ones the last read carried. */
  const objectVersions = useRef(
    new Map<string, { readonly base: string; readonly value: string }>()
  )
  const orderVersion = useRef<{ readonly base: string; readonly value: string } | null>(null)
  const inFlight = useRef(new Set<string>())
  /** Bumped on every reset, so a move answered after a reset changes nothing. */
  const generation = useRef(0)
  /** Mirror of the placements, read when a move starts to snapshot the card's previous one. */
  const placementsRef = useRef<ReadonlyMap<string, PlacementEntry>>(placementEntries)
  placementsRef.current = placementEntries

  const [scope, setScope] = useState(resetKey)
  if (scope !== resetKey) {
    // Reset during render (not in an effect) so no request is ever built from the old identity.
    setScope(resetKey)
    setPlacementEntries(new Map())
    setDenial(null)
    setAnnouncement(null)
    keys.current = new Map()
    objectVersions.current = new Map()
    orderVersion.current = null
    inFlight.current = new Set()
    generation.current += 1
  }

  const announce = useCallback((message: string, status: KanbanMoveOutcome['status']) => {
    announcementId.current += 1
    setAnnouncement({ id: announcementId.current, message, status })
  }, [])

  const requestMove = useCallback(
    async (command: KanbanMoveCommand): Promise<KanbanMoveOutcome> => {
      const subject = source?.subjectFor(command.objectRefId) ?? null
      const anchor =
        command.beforeObjectRefId === null
          ? null
          : (source?.subjectFor(command.beforeObjectRefId) ?? null)
      const groupFieldKey = source?.groupFieldKey ?? null
      if (
        !source ||
        groupFieldKey === null ||
        subject === null ||
        (Boolean(source.customFieldId) && subject?.cellToken === undefined) ||
        (command.beforeObjectRefId !== null && anchor === null) ||
        inFlight.current.has(command.objectRefId)
      ) {
        const outcome: KanbanMoveOutcome = { status: 'not_sent', command }
        announce(describe(outcome), outcome.status)
        return outcome
      }

      const currentOrderVersion = newerVersion(
        orderVersion.current ?? undefined,
        source.orderVersion
      )
      const request: Omit<BoardMoveRequest, 'idempotency_key'> = {
        membership_id: subject.membershipId,
        expected_source_group_key: boardMoveGroupKey(groupFieldKey, command.sourceLaneKey),
        target_group_key: boardMoveGroupKey(groupFieldKey, command.targetLaneKey),
        // Saved views are query-sorted: Core accepts only cross-group appends there.
        before_membership_id:
          source.viewKind === 'legacy_manual' ? (anchor?.membershipId ?? null) : null,
        after_membership_id: null,
        expected_object_version: newerVersion(
          objectVersions.current.get(subject.membershipId),
          subject.objectVersion
        ),
        expected_order_version: currentOrderVersion,
        ...(source.customFieldId ? { expected_cell_token: subject.cellToken } : {}),
      }
      const intent = fingerprint(request)
      const idempotencyKey = keys.current.get(intent) ?? mintIdempotencyKey()
      keys.current.set(intent, idempotencyKey)

      const started = generation.current
      const flight = inFlight.current
      flight.add(command.objectRefId)
      // The placement shown before this move (a settled move not yet re-read, say) is what a
      // failure restores; deleting it would drop the card back to an older lane.
      const previous = placementsRef.current.get(command.objectRefId)
      setPlacementEntries((current) => {
        const next = new Map(current)
        next.set(command.objectRefId, {
          laneKey: command.targetLaneKey,
          beforeObjectRefId:
            request.before_membership_id === null ? null : command.beforeObjectRefId,
          settled: false,
        })
        return next
      })

      let outcome: KanbanMoveOutcome
      try {
        const result = await moveBoardItem(source.boardId, source.viewId, {
          ...request,
          idempotency_key: idempotencyKey,
        })
        if (generation.current !== started) return { status: 'moved', command }
        keys.current.delete(intent)
        objectVersions.current.set(result.membership_id, {
          base: subject.objectVersion,
          value: result.object_version,
        })
        orderVersion.current = { base: source.orderVersion, value: result.order_version }
        setPlacementEntries((current) => {
          const entry = current.get(command.objectRefId)
          if (!entry) return current
          const next = new Map(current)
          next.set(command.objectRefId, { ...entry, settled: true })
          return next
        })
        outcome = { status: 'moved', command }
      } catch (caught) {
        const error =
          caught instanceof BoardMoveApiRequestError
            ? caught
            : new BoardMoveApiRequestError(
                caught instanceof Error ? caught.message : 'The Board move failed.',
                'network',
                0,
                null,
                null,
                null,
                null
              )
        if (generation.current !== started) return { status: 'failed', command, error }
        // A key that got an answer is spent — CoreEngine stored the failure under it. Only an
        // unknown outcome (no answer) keeps the key, so repeating the same move replays it.
        if (error.spendsIdempotencyKey) keys.current.delete(intent)
        if (error.kind === 'denied' && error.denialReason !== null) setDenial(error.denialReason)
        setPlacementEntries((current) => {
          const next = new Map(current)
          if (previous) next.set(command.objectRefId, previous)
          else next.delete(command.objectRefId)
          return next
        })
        outcome = { status: 'failed', command, error }
      } finally {
        flight.delete(command.objectRefId)
      }
      announce(describe(outcome), outcome.status)
      onSettled()
      return outcome
    },
    [announce, describe, mintIdempotencyKey, onSettled, source]
  )

  const reconcile = useCallback(() => {
    setPlacementEntries((current) => {
      if (![...current.values()].some((entry) => entry.settled)) return current
      return new Map([...current].filter(([, entry]) => !entry.settled))
    })
  }, [])

  const placements = useMemo<ReadonlyMap<string, KanbanPlacement>>(
    () =>
      new Map(
        [...placementEntries].map(([objectRefId, entry]) => [
          objectRefId,
          { laneKey: entry.laneKey, beforeObjectRefId: entry.beforeObjectRefId },
        ])
      ),
    [placementEntries]
  )
  const pendingObjectRefIds = useMemo<ReadonlySet<string>>(
    () =>
      new Set(
        [...placementEntries]
          .filter(([, entry]) => !entry.settled)
          .map(([objectRefId]) => objectRefId)
      ),
    [placementEntries]
  )

  return { placements, pendingObjectRefIds, announcement, denial, requestMove, reconcile }
}
