'use client'

import { useEffect, useState } from 'react'
import { useTranslations } from 'next-intl'
import {
  Alert,
  Button,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  StateNotice,
} from '@/design-system'
import { readBoards, type BoardDirectoryEntry } from '@/lib/api/boards'
import { includeObjectRecordInBoard } from '@/lib/api/objects'
import { ObjectLoading } from './ObjectLoading'
import styles from './objects.module.css'

/** A type-matched Board choice; Core still validates tenant, record and Board membership. */
export function ObjectRecordBoardInclusion({
  recordId,
  typeId,
}: {
  readonly recordId: string
  readonly typeId: string
}) {
  const t = useTranslations('objects.record')
  const [boards, setBoards] = useState<readonly BoardDirectoryEntry[] | null>(null)
  const [selected, setSelected] = useState('')
  const [state, setState] = useState<'loading' | 'ready' | 'saving' | 'saved' | 'failed'>('loading')

  useEffect(() => {
    const controller = new AbortController()
    setState('loading')
    setBoards(null)
    readBoards({ signal: controller.signal })
      .then((items) => {
        if (controller.signal.aborted) return
        // An omitted binding is unknown, never evidence that a Board matches this type.
        setBoards(items.filter((board) => board.primaryEntityTypeId === typeId))
        setState('ready')
      })
      .catch(() => {
        if (!controller.signal.aborted) setState('failed')
      })
    return () => controller.abort()
  }, [typeId])

  return (
    <section aria-label={t('addToBoard')} className={styles.stack}>
      <Label htmlFor="object-record-board-choice">{t('addToBoard')}</Label>
      {state === 'loading' ? <ObjectLoading label={t('boardsLoading')} rows={1} /> : null}
      {boards?.length === 0 ? <StateNotice kind="empty" message={t('noMatchingBoards')} /> : null}
      {boards && boards.length > 0 ? (
        <div className={styles.row}>
          <div className={styles.choice}>
            <Select
              value={selected}
              onValueChange={(next) => {
                setSelected(next)
                setState('ready')
              }}
              disabled={state === 'saving'}
            >
              <SelectTrigger id="object-record-board-choice" fill>
                <SelectValue placeholder={t('chooseBoard')} />
              </SelectTrigger>
              <SelectContent>
                {boards.map((board) => (
                  <SelectItem key={board.id} value={board.id}>
                    {board.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <Button
            variant="secondary"
            loading={state === 'saving'}
            disabled={!selected}
            onClick={async () => {
              if (!boards.some((board) => board.id === selected)) return
              setState('saving')
              try {
                await includeObjectRecordInBoard(recordId, selected)
                setState('saved')
              } catch {
                setState('failed')
              }
            }}
          >
            {t('addToBoard')}
          </Button>
        </div>
      ) : null}
      {state === 'saved' ? (
        <Alert tone="success" density="compact" description={t('boardAdded')} />
      ) : null}
      {state === 'failed' ? (
        <Alert tone="danger" density="compact" description={t('boardAddFailed')} />
      ) : null}
    </section>
  )
}
