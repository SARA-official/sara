'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslations } from 'next-intl'
import {
  AlertDialog,
  AlertDialogContent,
  Badge,
  Button,
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  MobileDrawer,
  Popover,
  PopoverContent,
  PopoverTrigger,
  SaraIcon,
} from '@/design-system'
import Link from 'next/link'
import styles from './PropertyRow.module.css'
import {
  clearExplicitTaskBoardMembership,
  getTaskBoardMemberships,
  isTaskBoardMembershipApiError,
  setExplicitTaskBoardMembership,
  type BoardMembershipEffect,
  type BoardMembershipOriginKind,
  type BoardMembershipSummary,
  type TaskBoardMembershipsResponse,
} from '@/lib/api/task-board-memberships'

import { toTaskDetailFailure } from '../../data/use-task-update'
import { useTaskBoards } from '../../data/use-task-boards'
import type { TaskDetailFailure } from './contract'

interface TaskBoardMembershipEditorProps {
  taskId: string
  primaryBoardId: string | null
  disabled?: boolean
  onMembershipsChange?: () => void
  primaryBoardName?: string
  onPrimaryBoardChange?: (boardId: string | null) => void
  mobile?: boolean
  onEditorOpen?: (open: boolean) => void
}

type LoadOptions = {
  silent?: boolean
}

function hasOrigin(
  membership: BoardMembershipSummary,
  kind: BoardMembershipOriginKind,
  effect?: BoardMembershipEffect
): boolean {
  return membership.origins.some(
    (origin) => origin.origin_kind === kind && (!effect || origin.effect === effect)
  )
}

/**
 * What the error banner renders: either one of this section's own translated literals
 * (`errors.primaryBoardPrecedence`), or a transport failure carried through `toTaskDetailFailure`
 * so it renders the backend's own reason, in the catalogue's words, never the raw transport text.
 */
type BoardMembershipError =
  | { kind: 'literal'; text: string }
  | { kind: 'failure'; failure: TaskDetailFailure }

export function useTaskBoardMembershipEditor({
  taskId,
  primaryBoardId,
  disabled = false,
  onMembershipsChange,
  primaryBoardName,
  onPrimaryBoardChange,
  mobile = false,
  onEditorOpen,
}: TaskBoardMembershipEditorProps) {
  const t = useTranslations('tasks.detail.boardMemberships')
  /* One section renders `tasks.detail.boardMemberships.*` and `errors.*`; a namespaced translator
     would print the second as its own key name. Same reason `TaskResult.tsx` holds both. */
  const root = useTranslations()
  const [pickerOpen, setPickerOpen] = useState(false)
  const [removing, setRemoving] = useState<{ id: string; name: string } | null>(null)
  const pressRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const plusRef = useRef<HTMLButtonElement>(null)
  useEffect(
    () => () => {
      if (pressRef.current) clearTimeout(pressRef.current)
    },
    []
  )
  function changePicker(next: boolean) {
    setPickerOpen(next)
    onEditorOpen?.(next)
  }
  function cancelPress() {
    if (pressRef.current) clearTimeout(pressRef.current)
    pressRef.current = null
  }
  const requestIdRef = useRef(0)
  const currentTaskIdRef = useRef(taskId)
  const mutationInFlightRef = useRef(false)
  const [snapshot, setSnapshot] = useState<TaskBoardMembershipsResponse | null>(null)
  const [featureAvailable, setFeatureAvailable] = useState<boolean | null>(null)
  /* Told apart from `featureAvailable` on purpose: "this Core does not serve the route" and "this
     Core has the capability switched off" are two different answers, and a section that renders
     neither leaves the reader unable to tell either from "this task is on no other Board". */
  const [unreachable, setUnreachable] = useState(false)
  const [loading, setLoading] = useState(true)
  const [mutatingBoardId, setMutatingBoardId] = useState<string | null>(null)
  const [error, setError] = useState<BoardMembershipError | null>(null)

  currentTaskIdRef.current = taskId

  const load = useCallback(
    async ({ silent = false }: LoadOptions = {}) => {
      const requestId = ++requestIdRef.current
      if (!silent) setLoading(true)
      setError(null)

      try {
        const nextSnapshot = await getTaskBoardMemberships(taskId)
        if (requestId !== requestIdRef.current) return

        setSnapshot(nextSnapshot)
        setFeatureAvailable(true)
        setUnreachable(false)
      } catch (membershipError) {
        if (requestId !== requestIdRef.current) return

        if (
          isTaskBoardMembershipApiError(membershipError) &&
          membershipError.code === 'FEATURE_DISABLED'
        ) {
          setFeatureAvailable(false)
          setUnreachable(false)
          setSnapshot(null)
          return
        }

        /* Everything else — a 404 from a Core that predates the route, a network error, a 500.
           The reader is told the memberships could not be read, in the catalogue's words rather
           than the transport's, and the section stays where it was. */
        setFeatureAvailable(true)
        setUnreachable(true)
        setSnapshot(null)
      } finally {
        if (requestId === requestIdRef.current) setLoading(false)
      }
    },
    [taskId]
  )

  useEffect(() => {
    setSnapshot(null)
    setFeatureAvailable(null)
    setUnreachable(false)
    setMutatingBoardId(null)
    mutationInFlightRef.current = false
    setError(null)
    void load()

    return () => {
      requestIdRef.current += 1
    }
  }, [load, primaryBoardId])

  const effectivePrimaryBoardId = snapshot?.primary_board_id ?? primaryBoardId
  // Core states the capability on the read. `false` means the mutation routes still answer 503,
  // so the section stays visible and read-only instead of vanishing. A Core that omits the field
  // keeps the previous editable behaviour.
  const readOnly = snapshot?.mutations_enabled === false

  /*
   * The Board list, read from the route's cache rather than from a second request of its own.
   *
   * This section used to call `getTaskBoards()` itself, which made it a second reader of a list the
   * screen, the shell's Boards section and the drawer's own Board row already answer from one cache
   * entry (`taskKeys.boards()`) — a private copy that no invalidation reached, so a Board created
   * in the manager was offered here only after the drawer had been closed and opened again.
   *
   * It is asked for only when it could be used: memberships have been read and Core has not said
   * the mutations are off. Nothing can be added in either of the other states, and the list would
   * be an answer nobody is looking at.
   */
  const boardsNeeded = (snapshot !== null && !readOnly) || Boolean(onPrimaryBoardChange)
  const boardsQuery = useTaskBoards({ enabled: boardsNeeded })
  const boards = useMemo(() => boardsQuery.data ?? [], [boardsQuery.data])
  const refetchBoards = boardsQuery.refetch
  const additionalMemberships = useMemo(
    () =>
      (snapshot?.memberships || []).filter(
        (membership) =>
          membership.board_id !== effectivePrimaryBoardId &&
          membership.is_active &&
          membership.resolved_effect === 'include'
      ),
    [effectivePrimaryBoardId, snapshot?.memberships]
  )
  const availableBoards = useMemo(() => {
    const occupiedBoardIds = new Set(additionalMemberships.map((membership) => membership.board_id))
    if (effectivePrimaryBoardId) occupiedBoardIds.add(effectivePrimaryBoardId)

    return boards.filter((board) => !board.archived_at && !occupiedBoardIds.has(board.id))
  }, [additionalMemberships, boards, effectivePrimaryBoardId])

  const runMutation = useCallback(
    async (boardId: string, mutation: () => Promise<unknown>) => {
      if (disabled || mutationInFlightRef.current) return
      const actionTaskId = taskId
      mutationInFlightRef.current = true
      setMutatingBoardId(boardId)
      setError(null)

      try {
        await mutation()
        if (actionTaskId !== currentTaskIdRef.current) return
        await load({ silent: true })
        onMembershipsChange?.()
      } catch (mutationError) {
        if (actionTaskId !== currentTaskIdRef.current) return

        if (
          isTaskBoardMembershipApiError(mutationError) &&
          mutationError.code === 'FEATURE_DISABLED'
        ) {
          setFeatureAvailable(false)
          setUnreachable(false)
          return
        }

        if (
          isTaskBoardMembershipApiError(mutationError) &&
          mutationError.code === 'PRIMARY_BOARD_PRECEDENCE'
        ) {
          await load({ silent: true })
          onMembershipsChange?.()
          setError({ kind: 'literal', text: t('errors.primaryBoardPrecedence') })
          return
        }

        setError({ kind: 'failure', failure: toTaskDetailFailure(mutationError) })
      } finally {
        if (actionTaskId === currentTaskIdRef.current) {
          mutationInFlightRef.current = false
          setMutatingBoardId(null)
        }
      }
    },
    [disabled, load, onMembershipsChange, t, taskId]
  )

  const setExplicit = useCallback(
    (boardId: string, effect: BoardMembershipEffect) =>
      runMutation(boardId, () => setExplicitTaskBoardMembership(taskId, boardId, effect)),
    [runMutation, taskId]
  )

  const clearExplicit = useCallback(
    (boardId: string) =>
      runMutation(boardId, () => clearExplicitTaskBoardMembership(taskId, boardId)),
    [runMutation, taskId]
  )

  /*
   * The section is never absent.
   *
   * It used to return null the moment Core answered FEATURE_DISABLED, which left the drawer with
   * no statement at all about a task's Boards — indistinguishable from a task that is on none. A
   * reader has to be able to tell three things apart: the data is empty, the data could not be
   * loaded, or the capability is not available here. So the title always stands, and exactly one
   * of those three sentences stands under it.
   */
  const capabilityOff = featureAvailable === false
  const readOnlyCopy = capabilityOff || readOnly

  /*
   * What the banner says, from two sources with one rendering.
   *
   * A mutation's own failure is the more recent answer and takes precedence; the shared Board read
   * failing is the standing one behind it. Both print the catalogue's sentence for the backend's
   * code, never the transport's text.
   */
  const shownError: BoardMembershipError | null =
    error ??
    (boardsNeeded && boardsQuery.isError
      ? { kind: 'failure', failure: toTaskDetailFailure(boardsQuery.error) }
      : null)

  /* The section waits for both reads before it draws a control: an empty picker that fills in a
     moment later reads as "no Boards left to add", which is a different answer. */
  const waitingForBoards = boardsNeeded && boardsQuery.isLoading

  const shown = (snapshot?.memberships ?? []).filter(
    (membership) => membership.is_active && membership.resolved_effect === 'include'
  )
  const chips = shown.map((membership) => ({
    id: membership.board_id,
    name: membership.board.name,
    archived: Boolean(membership.board.archived_at),
    automatic: membership.winning_origin_kind === 'scope',
  }))
  if (effectivePrimaryBoardId && !chips.some((chip) => chip.id === effectivePrimaryBoardId))
    chips.unshift({
      id: effectivePrimaryBoardId,
      name: primaryBoardName ?? t('readOnly.primaryLabel'),
      archived: false,
      automatic: false,
    })
  const manualChips = chips.filter((chip) => !chip.automatic)
  const automaticChips = chips.filter((chip) => chip.automatic)
  const canEditMembership =
    !readOnlyCopy && !unreachable && !loading && !waitingForBoards && !disabled
  // The native Primary Board writer remains available when multi-Board capability is off.
  const canEditPrimary =
    Boolean(onPrimaryBoardChange) &&
    !loading &&
    !waitingForBoards &&
    !disabled &&
    !boardsQuery.isError
  const canEdit = canEditMembership || canEditPrimary
  /* The list stands straight in the popover or sheet that the plus opens: no second field in between. */
  const picker = (
    <Command
      appearance="bare"
      density="compact"
      filter={(value, search, keywords) =>
        (keywords ?? []).join(' ').toLowerCase().includes(search.trim().toLowerCase()) ? 1 : 0
      }
      label={t('searchLabel')}
    >
      <CommandInput placeholder={t('searchPlaceholder')} />
      <CommandList aria-label={t('comboboxLabel')}>
        <CommandEmpty>{t('emptySearch')}</CommandEmpty>
        <CommandGroup>
          {availableBoards.map((board) => (
            <CommandItem
              disabled={!canEdit || Boolean(mutatingBoardId)}
              key={board.id}
              keywords={[board.name, board.description ?? '']}
              onSelect={() => {
                changePicker(false)
                if ((!effectivePrimaryBoardId || readOnlyCopy || unreachable) && onPrimaryBoardChange)
                  onPrimaryBoardChange(board.id)
                else void setExplicit(board.id, 'include')
              }}
              value={board.id}
            >
              <span className={styles.boardOption}>
                <span>{board.name}</span>
                {board.description ? (
                  <span className={styles.boardOptionDescription} title={board.description}>
                    {board.description}
                  </span>
                ) : null}
              </span>
            </CommandItem>
          ))}
        </CommandGroup>
      </CommandList>
    </Command>
  )
  /* The quiet ghost icon button right after the last chip, centred on the chip line (v7: 28 px). */
  const plus = (
    <Button
      ref={plusRef}
      type="button"
      variant="ghost"
      size="xs"
      iconOnly
      icon="action.create"
      aria-label={t('add')}
      disabled={!canEdit || Boolean(mutatingBoardId) || Boolean(boardsQuery.isError)}
      onClick={mobile ? () => changePicker(true) : undefined}
    />
  )
  const renderChip = (chip: (typeof chips)[number]) => (
    <Link
      key={chip.id}
      href={`/boards/${chip.id}`}
      className={styles.chip}
      aria-label={mobile && chip.automatic ? `${chip.name} — ${t('badges.scopeDerived')}` : undefined}
      onContextMenu={(event) => {
        if (
          !(chip.id === effectivePrimaryBoardId ? canEditPrimary : canEditMembership) ||
          chip.archived
        )
          return
        event.preventDefault()
        setRemoving(chip)
        onEditorOpen?.(true)
      }}
      onPointerDown={(event) => {
        if (
          event.pointerType !== 'touch' ||
          !(chip.id === effectivePrimaryBoardId ? canEditPrimary : canEditMembership) ||
          chip.archived
        )
          return
        cancelPress()
        pressRef.current = setTimeout(() => {
          setRemoving(chip)
          onEditorOpen?.(true)
        }, 500)
      }}
      onPointerUp={cancelPress}
      onPointerCancel={cancelPress}
      onPointerMove={cancelPress}
      onClick={(event) => {
        if (removing) event.preventDefault()
      }}
    >
      {mobile ? <Badge data-task-badge="" icon={chip.automatic ? 'entity.automation' : false} size="sm">
        <span title={chip.name}>{chip.name}</span>
      </Badge> : <span className={styles.chipLabel}>
        {chip.automatic ? (
          <SaraIcon name="entity.automation" label={t('badges.scopeDerived')} size="xs" />
        ) : null}
        <span className={styles.chipName} title={chip.name}>
          {chip.name}
        </span>
      </span>}
    </Link>
  )
  const manual = (
    <div className={styles.boards} data-testid="task-board-membership-editor">
      {manualChips.map(renderChip)}
      {manualChips.length === 0 && !loading ? (
        <span className={styles.empty}>{root('tasks.detail.boardProperties.empty')}</span>
      ) : null}
      {(capabilityOff || readOnly) && !onPrimaryBoardChange ? null : mobile ? (
        <>
          {plus}
          <MobileDrawer
            open={pickerOpen}
            onOpenChange={changePicker}
            title={t('add')}
            closeLabel={t('cancel')}
            getReturnFocusTarget={() => plusRef.current}
          >
            <div className={styles.boardPicker}>{picker}</div>
          </MobileDrawer>
        </>
      ) : (
        <Popover modal={false} open={pickerOpen} onOpenChange={changePicker}>
          <PopoverTrigger asChild>{plus}</PopoverTrigger>
          <PopoverContent align="start" aria-label={t('add')} flush width="xl">
            {picker}
          </PopoverContent>
        </Popover>
      )}
      {(loading && !snapshot) || waitingForBoards ? (
        <span role="status">{t('loading')}</span>
      ) : null}
      {unreachable ? (
        <span data-testid="task-board-membership-unavailable" role="status">
          {t('readOnly.unavailable')}{' '}
          <Button type="button" variant="ghost" size="sm" onClick={() => void load()}>
            {t('actions.retry')}
          </Button>
        </span>
      ) : null}
      {shownError ? (
        <div role="alert">
          {shownError.kind === 'literal'
            ? shownError.text
            : root(shownError.failure.messageKey, shownError.failure.params)}
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={loading || Boolean(mutatingBoardId)}
            onClick={() => {
              void load()
              if (boardsNeeded) void refetchBoards()
            }}
          >
            {t('actions.retry')}
          </Button>
        </div>
      ) : null}
      <AlertDialog
        open={removing !== null}
        onOpenChange={(open) => {
          if (!open) {
            setRemoving(null)
            onEditorOpen?.(false)
          }
        }}
      >
        <AlertDialogContent
          title={t('removeConfirm', { board: removing?.name ?? '' })}
          target={removing?.name ?? ''}
          verb={t('actions.remove')}
          cancelLabel={t('cancel')}
          confirmLabel={t('actions.remove')}
          consequence={t('removeConfirm', { board: removing?.name ?? '' })}
          confirmDisabled={disabled || Boolean(mutatingBoardId)}
          onConfirm={() => {
            if (!removing) return
            const id = removing.id
            setRemoving(null)
            onEditorOpen?.(false)
            if (id === effectivePrimaryBoardId) onPrimaryBoardChange?.(null)
            else {
              const membership = shown.find((entry) => entry.board_id === id)
              if (membership && hasOrigin(membership, 'scope', 'include'))
                void setExplicit(id, 'exclude')
              else void clearExplicit(id)
            }
          }}
        />
      </AlertDialog>
    </div>
  )
  return {
    manual,
    automatic:
      automaticChips.length > 0 ? (
        <div className={styles.boards} data-testid="task-automatic-board-memberships">
          {automaticChips.map(renderChip)}
        </div>
      ) : null,
  }
}

/** Standalone use keeps the editor's canonical read and mutation controls in one instance. */
export function TaskBoardMembershipEditor(props: TaskBoardMembershipEditorProps) {
  const rows = useTaskBoardMembershipEditor(props)
  return (
    <>
      {rows.manual}
      {rows.automatic}
    </>
  )
}
