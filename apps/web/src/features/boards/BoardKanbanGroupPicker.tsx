'use client'

import { useId, useMemo } from 'react'
import { useTranslations } from 'next-intl'
import type { BoardQueryRuntimeFieldRef } from '@sara/contracts'

import {
  Button,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/design-system'

import {
  defaultKanbanCardField,
  type KanbanGroupFieldCandidate,
  kanbanGroupFieldCandidates,
} from '@/features/boards/boardKanbanModel'
import type { BoardEntitySchemaState } from '@/features/boards/useBoardEntitySchema'
import styles from './BoardForm.module.css'

/**
 * BRD-M07 — choose the field a Kanban groups its lanes by, from the Board's own schema.
 *
 * Only fields of the query's entity type whose lane key the renderer can read are offered:
 * select, status, multi_select (grouped with `explode`), checkbox and number fields, plus the
 * allow-listed native Task status and priority columns. Core stays the authority and answers
 * `grouping_invalid` for anything else.
 */

export type KanbanGroupFieldsState =
  | { readonly status: 'idle' }
  | { readonly status: 'loading' }
  | { readonly status: 'failed' }
  | { readonly status: 'disclosed'; readonly lines: readonly string[] }
  | {
      readonly status: 'ready'
      readonly candidates: readonly KanbanGroupFieldCandidate[]
      /** The card title field used when the URL chooses no card fields. */
      readonly titleField: BoardQueryRuntimeFieldRef | null
    }

/** The groupable fields of the screen's shared schema read. */
export function useKanbanGroupFields(
  schema: BoardEntitySchemaState,
  queryEntityTypeKey: string
): KanbanGroupFieldsState {
  return useMemo<KanbanGroupFieldsState>(() => {
    if (schema.status === 'idle') return { status: 'idle' }
    if (schema.status === 'loading') return { status: 'loading' }
    if (schema.status === 'failed') return { status: 'failed' }
    const read = schema
    if (read.read.read_state !== 'loaded' || !read.read.data.storage_present) {
      return { status: 'disclosed', lines: read.read.disclosure_lines }
    }
    return {
      status: 'ready',
      candidates: kanbanGroupFieldCandidates(read.read.data, queryEntityTypeKey).filter(
        (candidate) => candidate.unavailable === null
      ),
      titleField: defaultKanbanCardField(read.read.data, queryEntityTypeKey),
    }
  }, [queryEntityTypeKey, schema])
}

export interface BoardKanbanGroupPickerProps {
  readonly state: KanbanGroupFieldsState
  /** The current `?group=` value. */
  readonly selected: string | null
  readonly onChange: (param: string) => void
  readonly onManageOptions?: (candidate: KanbanGroupFieldCandidate) => void
}

export function BoardKanbanGroupPicker({
  state,
  selected,
  onChange,
  onManageOptions,
}: BoardKanbanGroupPickerProps) {
  const t = useTranslations('boards.query.group')
  const hintId = useId()

  if (state.status === 'idle') return null
  if (state.status === 'loading') {
    return (
      <p className={styles.hint} role="status">
        {t('loading')}
      </p>
    )
  }
  if (state.status === 'failed') {
    return (
      <p className={styles.error} role="alert">
        {t('failed')}
      </p>
    )
  }
  if (state.status === 'disclosed') {
    return (
      <div className={styles.hint}>
        {state.lines.map((line) => (
          <p key={line}>{line}</p>
        ))}
      </div>
    )
  }
  if (state.candidates.length === 0) {
    return <p className={styles.hint}>{t('none')}</p>
  }

  const known = state.candidates.some((candidate) => candidate.param === selected)
  const selectedCandidate = known
    ? state.candidates.find((candidate) => candidate.param === selected)
    : undefined
  return (
    <div className={styles.stack}>
      <Select value={known ? (selected ?? undefined) : undefined} onValueChange={onChange}>
        <SelectTrigger size="sm" fill aria-label={t('label')} aria-describedby={hintId}>
          <SelectValue placeholder={t('label')} />
        </SelectTrigger>
        <SelectContent>
          {state.candidates.map((candidate) => (
            <SelectItem key={candidate.param} value={candidate.param}>
              {candidate.name}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <p id={hintId} className={styles.hint}>
        {t('hint')}
      </p>
      {selectedCandidate && onManageOptions ? (
        <div>
          <Button
            type="button"
            size="sm"
            variant="neutral"
            onClick={() => onManageOptions(selectedCandidate)}
          >
            {t('manageLanes')}
          </Button>
        </div>
      ) : null}
    </div>
  )
}
