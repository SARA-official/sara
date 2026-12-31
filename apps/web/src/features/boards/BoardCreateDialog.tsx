'use client'

import type { BoardDirectoryEntry } from '@/lib/api/boards'
import { BoardContentDialog } from './BoardContentDialog'

interface BoardCreateDialogProps {
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  readonly onCreated: (board: BoardDirectoryEntry) => void
}

/** Creating a Board uses the same window as its settings; see `BoardContentDialog`. */
export function BoardCreateDialog({ open, onOpenChange, onCreated }: BoardCreateDialogProps) {
  return (
    <BoardContentDialog mode="create" open={open} onOpenChange={onOpenChange} onCreated={onCreated} />
  )
}
