'use client'

/**
 * Add task (spec section 9): an empty drawer with the title field focused.
 *
 * The task exists only once it has a title. Enter or leaving the field creates it; closing with a
 * typed title creates it too; closing without one discards the drawer and writes nothing. The new
 * task's status is the board's default for new tasks, handed in by the lane (`status`).
 *
 * Creation goes through `useTaskCreate` unchanged. When it succeeds, `onCreated` receives the task
 * so the lane can open it in the normal detail drawer; this component then closes itself.
 *
 * The lane mounts it next to `TaskDetail`:
 *   <NewTaskDrawer open={newTaskOpen} status={boardDefaultStatus} boardId={...}
 *     onClose={() => setNewTaskOpen(false)} onCreated={(task) => navigate({ taskId: task.id })} />
 * and opens it from the header "Add task" button and from `useNewTaskShortcut`.
 */

import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { useTranslations } from 'next-intl'

import type { TaskWorkflowStatusKey } from '@sara/contracts'

import { Alert, Button, DrawerHeader, Input, MobileDrawer, SideDrawer } from '@/design-system'
import type { Task } from '@/lib/api/tasks'

import { useTaskCreate } from '../../data/use-task-create'
import styles from './NewTaskDrawer.module.css'

const KEY_ENTER = 'Enter'
const KEY_ESCAPE = 'Escape'
const NEW_TASK_STANDARD_WIDTH = 640

function newTaskStops(available: number) {
  const room = Math.max(Math.round(available), 0)
  return [
    { id: 'standard', width: Math.min(NEW_TASK_STANDARD_WIDTH, room) },
    { id: 'full', width: room },
  ]
}

export interface NewTaskDrawerProps {
  open: boolean
  /** The board's default status for new tasks. */
  status: TaskWorkflowStatusKey
  boardId?: string | null
  projectId?: string | null
  onClose: () => void
  onCreated: (task: Task) => void
}

export function NewTaskDrawer(props: NewTaskDrawerProps) {
  if (!props.open) return null
  return <NewTaskDrawerOpen {...props} />
}

function NewTaskDrawerOpen({ status, boardId, projectId, onClose, onCreated }: NewTaskDrawerProps) {
  const t = useTranslations('tasks.detail')
  const navigation = useTranslations('navigation')
  const [title, setTitle] = useState('')
  const [failed, setFailed] = useState(false)
  const [stop, setStop] = useState<'standard' | 'full'>('standard')
  /* One create per drawer: Enter, blur and close can all fire for the same typed title. */
  const submitted = useRef(false)
  const closeRef = useRef(onClose)
  closeRef.current = onClose

  const create = useTaskCreate({
    onCreated: (task) => {
      onCreated(task)
      closeRef.current()
    },
    onFailure: () => {
      submitted.current = false
      setFailed(true)
    },
  })
  const mutate = create.mutate

  const submit = useCallback((): boolean => {
    const next = title.trim()
    if (next.length === 0 || submitted.current) return false
    submitted.current = true
    setFailed(false)
    mutate({
      title: next,
      status,
      ...(boardId === undefined ? {} : { boardId }),
      ...(projectId === undefined ? {} : { projectId }),
    })
    return true
  }, [boardId, mutate, projectId, status, title])

  /* Closing with a typed title creates the task (and its success closes the drawer); without one
     the drawer is simply dropped. */
  const close = useCallback(() => {
    if (!submit()) onClose()
  }, [onClose, submit])

  const focusField = useCallback((node: HTMLInputElement | null) => {
    node?.focus()
  }, [])

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === KEY_ENTER) {
      event.preventDefault()
      submit()
    } else if (event.key === KEY_ESCAPE) {
      event.preventDefault()
      event.stopPropagation()
      close()
    }
  }

  /* On phones MobileDrawer already handles Escape outside the field. */
  useEffect(() => {
    const handler = (event: globalThis.KeyboardEvent) => {
      if (event.key !== KEY_ESCAPE || event.defaultPrevented) return
      if (!window.matchMedia?.('(width < 768px)').matches) close()
    }
    document.addEventListener('keydown', handler)
    return () => document.removeEventListener('keydown', handler)
  }, [close])

  const content = (
    <div className={styles.body}>
      <Input
        aria-label={t('newTask.titleLabel')}
        disabled={create.isPending}
        onBlur={() => {
          submit()
        }}
        onChange={(event) => setTitle(event.target.value)}
        onKeyDown={onKeyDown}
        placeholder={t('newTask.titlePlaceholder')}
        ref={focusField}
        value={title}
      />
      <p className={styles.hint}>{t('newTask.hint')}</p>
      {failed ? <Alert icon="status.danger" title={t('newTask.failed')} tone="danger" /> : null}
    </div>
  )

  const phoneBody = <div className={styles.phoneScroll} data-sara-scroll="">{content}</div>
  return (
    <SideDrawer
      actions={
        <Button
          aria-label={t('newTask.close')}
          icon="action.close"
          iconOnly
          onClick={close}
          size="sm"
          type="button"
          variant="ghost"
        />
      }
      handleLabel={t('drawerResize')}
      label={t('newTask.label')}
      layer="window"
      onMinimize={close}
      onOpenChange={(next) => {
        if (!next) close()
      }}
      onStopChange={(id) => setStop(id === 'full' ? 'full' : 'standard')}
      open
      phone={
        <MobileDrawer
          edgeToEdge
          header={<DrawerHeader title={t('newTask.label')} closeLabel={t('newTask.close')} onClose={close} />}
          onOpenChange={(next) => {
            if (!next) close()
          }}
          open
          pointLabels={{
            compact: navigation('chatFooter.sizeCompact'),
            half: navigation('chatFooter.sizeHalf'),
            full: navigation('chatFooter.sizeFull'),
          }}
          resizeLabel={t('drawerResize')}
          title={t('newTask.label')}
        >
          {phoneBody}
        </MobileDrawer>
      }
      phoneBreakpoint={768}
      stop={stop}
      stopLabels={{ standard: t('stop.standard'), full: t('stop.full') }}
      stops={newTaskStops}
      title={<span>{t('newTask.label')}</span>}
    >
      {content}
    </SideDrawer>
  )
}
