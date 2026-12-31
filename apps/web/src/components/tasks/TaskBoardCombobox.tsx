'use client'

import { useEffect, useMemo, useState } from 'react'
import { Combobox, SaraIcon, type ComboboxOption } from '@/design-system'
import { getTaskBoards, type TaskBoard } from '@/lib/api/task-boards'

export const NO_TASK_BOARD_VALUE = '__no_board__'

function getBoardDescription(board: TaskBoard): string {
  if (board.owner_type === 'goal') {
    return board.goal_title
      ? `${board.initiative_name || 'Initiative'} / ${board.goal_title}`
      : 'Goal-owned board'
  }
  if (board.owner_type === 'initiative') {
    return board.initiative_name || 'Initiative-owned board'
  }
  return 'Not connected'
}

const BOARD_ICON = <SaraIcon decorative name="entity.project" size="sm" />
const GOAL_ICON = <SaraIcon decorative name="entity.goal" size="sm" />

export interface TaskBoardComboboxProps {
  value: string
  onChange: (value: string) => void
  boards?: TaskBoard[]
  placeholder?: string
  disabled?: boolean
  className?: string
  /** Set by a surrounding `Field`, so its label and messages reach the control. */
  id?: string
  'aria-describedby'?: string
  allowNoBoard?: boolean
  noBoardLabel?: string
  missingValueLabel?: string
  onBoardsLoaded?: (boards: TaskBoard[]) => void
}

export function TaskBoardCombobox({
  value,
  onChange,
  boards: controlledBoards,
  placeholder = 'Select a board...',
  disabled = false,
  className,
  id,
  'aria-describedby': ariaDescribedBy,
  allowNoBoard = true,
  noBoardLabel = 'No board',
  missingValueLabel = 'Missing board',
  onBoardsLoaded,
}: TaskBoardComboboxProps) {
  const [loadedBoards, setLoadedBoards] = useState<TaskBoard[]>([])
  const [loading, setLoading] = useState(false)
  const boards = controlledBoards ?? loadedBoards

  useEffect(() => {
    if (controlledBoards) return
    let cancelled = false

    const loadBoards = async () => {
      setLoading(true)
      try {
        const nextBoards = await getTaskBoards()
        if (cancelled) return
        setLoadedBoards(nextBoards)
        onBoardsLoaded?.(nextBoards)
      } catch (error) {
        console.error('Failed to load task boards:', error)
      } finally {
        if (!cancelled) setLoading(false)
      }
    }

    void loadBoards()
    return () => {
      cancelled = true
    }
  }, [controlledBoards, onBoardsLoaded])

  const options = useMemo<ComboboxOption[]>(() => {
    const nextOptions = boards.map((board) => ({
      value: board.id,
      label: board.name,
      description: getBoardDescription(board),
      searchText: `${board.name} ${getBoardDescription(board)} ${board.owner_type}`,
      leading: board.owner_type === 'goal' ? GOAL_ICON : BOARD_ICON,
    }))

    if (allowNoBoard) {
      nextOptions.unshift({
        value: NO_TASK_BOARD_VALUE,
        label: noBoardLabel,
        description: 'Default unconnected tasks',
        searchText: `${noBoardLabel} none unconnected default unrelated`,
        leading: BOARD_ICON,
      })
    }

    if (value && value !== NO_TASK_BOARD_VALUE && !boards.some((board) => board.id === value)) {
      nextOptions.unshift({
        value,
        label: missingValueLabel,
        description: 'This board is unavailable or archived',
        searchText: `${missingValueLabel} missing archived deleted board`,
        leading: BOARD_ICON,
      })
    }

    return nextOptions
  }, [allowNoBoard, boards, missingValueLabel, noBoardLabel, value])

  return (
    <Combobox
      aria-describedby={ariaDescribedBy}
      className={className}
      disabled={disabled}
      emptyMessage="No boards found"
      id={id}
      label="Board"
      loading={loading && !controlledBoards}
      onValueChange={(next) => onChange(next ?? '')}
      options={options}
      showSelectedDescription
      placeholder={placeholder}
      searchLabel="Search boards"
      searchPlaceholder="Search boards..."
      value={value || NO_TASK_BOARD_VALUE}
    />
  )
}
