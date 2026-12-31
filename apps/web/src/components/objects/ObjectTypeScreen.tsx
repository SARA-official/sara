'use client'

import Link from 'next/link'
import { useEffect, useState } from 'react'
import { useTranslations } from 'next-intl'
import { useRouter } from 'next/navigation'
import type { BoardEntityField, BoardEntityType } from '@sara/contracts'
import { Button, PageHeader, PanelCard, StateNotice } from '@/design-system'
import { BoardFieldAuthoringDialog } from '@/features/boards/BoardFieldAuthoringDialog'
import { BoardRecordCreateDialog } from '@/features/boards/BoardRecordCreateDialog'
import { readBoards } from '@/lib/api/boards'
import { readObjectTypes } from '@/lib/api/objects'
import { ObjectLoading } from './ObjectLoading'
import { ObjectTypeTable } from './ObjectTypeTable'
import styles from './objects.module.css'

type TypeState =
  | { state: 'loading' }
  | { state: 'error' }
  | { state: 'missing' }
  | { state: 'loaded'; type: BoardEntityType; fields: BoardEntityField[]; creationBoardId?: string }

export function ObjectTypeScreen({ typeKey }: { readonly typeKey: string }) {
  const t = useTranslations('objects')
  const router = useRouter()
  const [state, setState] = useState<TypeState>({ state: 'loading' })
  const [revision, setRevision] = useState(0)
  const [editing, setEditing] = useState<BoardEntityField | null | undefined>(undefined)
  const [creatingRecord, setCreatingRecord] = useState(false)

  useEffect(() => {
    const controller = new AbortController()
    setState({ state: 'loading' })
    readObjectTypes(controller.signal)
      .then(async (response) => {
        if (controller.signal.aborted) return
        if (response.read_state !== 'loaded' || response.storage_state !== 'present') {
          setState({ state: 'error' })
          return
        }
        const entry = response.data.entity_types.find(
          ({ entity_type }) => entity_type.key === typeKey && entity_type.status === 'active'
        )
        const matchingBoards =
          entry?.entity_type.entity_kind === 'custom'
            ? (await readBoards({ signal: controller.signal })).filter(
                (board) => board.primaryEntityTypeId === entry.entity_type.id
              )
            : []
        if (controller.signal.aborted) return
        setState(
          entry
            ? {
                state: 'loaded',
                type: entry.entity_type,
                fields: entry.fields,
                ...(matchingBoards.length === 1 ? { creationBoardId: matchingBoards[0]!.id } : {}),
              }
            : { state: 'missing' }
        )
      })
      .catch(() => {
        if (!controller.signal.aborted) setState({ state: 'error' })
      })
    return () => controller.abort()
  }, [typeKey, revision])

  return (
    <main className={styles.page}>
      <div className={styles.head}>
        <Button
          asChild
          variant="ghost"
          appearance="link"
          flush
          size="sm"
          leadingIcon="navigation.back"
        >
          <Link href="/settings/data-model">{t('type.back')}</Link>
        </Button>
        {state.state === 'loaded' ? (
          <PageHeader
            title={state.type.name_plural}
            description={state.type.description || undefined}
          />
        ) : null}
      </div>
      {state.state === 'loading' ? <ObjectLoading label={t('loading')} /> : null}
      {state.state === 'error' ? (
        <StateNotice
          kind="error"
          message={t('loadFailed')}
          action={{ label: t('retry'), onAction: () => setRevision((current) => current + 1) }}
        />
      ) : null}
      {state.state === 'missing' ? <StateNotice kind="error" message={t('type.notFound')} /> : null}
      {state.state === 'loaded' ? (
        <>
          <PanelCard
            aria-labelledby="object-attributes-title"
            titleId="object-attributes-title"
            title={t('type.attributes')}
            description={state.type.entity_kind === 'system' ? t('type.locked') : undefined}
            actions={
              <Button
                variant="neutral"
                size="sm"
                leadingIcon="action.create"
                onClick={() => setEditing(null)}
              >
                {t('type.addAttribute')}
              </Button>
            }
          >
            <ul className={styles.attributes}>
              {state.fields
                .filter((field) => field.archived_at === null && field.scope === 'object')
                .sort((left, right) => left.sort_order - right.sort_order)
                .map((field) => (
                  <li className={styles.attribute} key={field.id}>
                    <span className={styles.attributeName}>{field.name}</span>
                    {!field.is_system && field.native_column === null ? (
                      <Button variant="ghost" size="sm" onClick={() => setEditing(field)}>
                        {t('directory.rename')}
                      </Button>
                    ) : null}
                  </li>
                ))}
            </ul>
          </PanelCard>
          <PanelCard
            aria-labelledby="object-records-title"
            titleId="object-records-title"
            title={t('type.records')}
            actions={
              state.type.entity_kind === 'custom' ? (
                <Button
                  size="sm"
                  leadingIcon="action.create"
                  onClick={() => setCreatingRecord(true)}
                >
                  {t('type.createRecord')}
                </Button>
              ) : state.type.key === 'task' ? (
                <Button asChild variant="neutral" size="sm">
                  <Link href="/tasks">{t('type.openTasks')}</Link>
                </Button>
              ) : undefined
            }
          >
            <ObjectTypeTable
              typeKey={typeKey}
              fields={state.fields}
              titleFieldId={state.type.title_field_id}
              custom={state.type.entity_kind === 'custom'}
              revision={revision}
            />
          </PanelCard>
          {state.type.entity_kind === 'custom' ? (
            <BoardRecordCreateDialog
              {...(state.creationBoardId
                ? { boardId: state.creationBoardId }
                : { objectTypeKey: typeKey })}
              entityType={state.type}
              fields={state.fields}
              open={creatingRecord}
              onOpenChange={setCreatingRecord}
              onCreated={(recordId) =>
                router.push(
                  `/objects/${encodeURIComponent(typeKey)}/${encodeURIComponent(recordId)}`
                )
              }
            />
          ) : null}
          <BoardFieldAuthoringDialog
            objectTypeKey={typeKey}
            entityTypeId={state.type.id}
            entityTypeName={state.type.name_singular}
            schemaVersion={state.type.schema_version}
            titleFieldId={state.type.title_field_id}
            field={editing ?? undefined}
            open={editing !== undefined}
            onOpenChange={(open) => {
              if (!open) setEditing(undefined)
            }}
            onSaved={() => setRevision((current) => current + 1)}
          />
        </>
      ) : null}
    </main>
  )
}
