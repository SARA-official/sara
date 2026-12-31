'use client'

import { useEffect, useState } from 'react'
import Link from 'next/link'
import { LinkOpeningMark } from '@/lib/navigation/record-open'
import { useRouter } from 'next/navigation'
import { useTranslations } from 'next-intl'
import type { BoardEntityType, BoardEntityField } from '@sara/contracts'
import {
  Alert,
  AlertDialog,
  AlertDialogContent,
  Badge,
  Button,
  Card,
  Field,
  Input,
  SaraIcon,
  cn,
  type IconName,
} from '@/design-system'
import { ErrorRow } from '@/components/settings/shared/SettingsControls'
import {
  SettingsGroupSkeleton,
  SettingsPageFrame,
} from '@/components/settings/shared/SettingsPageFrame'
import { BoardCustomTypeDialog } from '@/features/boards/BoardCustomTypeDialog'
import { getBoardOptionColorChoice } from '@/features/tasks/panes/detail/BoardFieldPropertyValue'
import { archiveObjectType, readObjectTypes, updateObjectType } from '@/lib/api/objects'

import styles from './page.module.css'

type TypeEntry = { entity_type: BoardEntityType; fields: BoardEntityField[] }
const OBJECT_ICONS = {
  folder: 'entity.project',
  briefcase: 'entity.company',
  star: 'action.favourite',
} as const satisfies Record<string, IconName>
// Exact native seed metadata; unfamiliar or authored values stay visible unchanged.
const NATIVE_SYSTEM_TYPES = {
  task: ['Task', 'Tasks', 'task'],
  note: ['Note', 'Notes', 'notes'],
  company: ['Company', 'Companies', 'company'],
  initiative: ['Initiative', 'Initiatives', 'initiative'],
  initiative_goal: ['Goal', 'Goals', 'initiative_goal'],
  initiative_deliverable: ['Deliverable', 'Deliverables', 'initiative_deliverable'],
  ai_proposal: ['Proposal', 'Proposals', 'ai_proposal'],
  calendar_event: ['Calendar event', 'Calendar events', 'calendar_event'],
  email_message: ['Email', 'Emails', 'email_message'],
  email_thread: ['Email thread', 'Email threads', 'email_thread'],
  asset: ['Asset', 'Assets', 'assets'],
  contact: ['Contact', 'Contacts', 'contact'],
} as const

function nativeSystemType(entry: BoardEntityType) {
  if (
    entry.entity_kind !== 'system' ||
    !Object.prototype.hasOwnProperty.call(NATIVE_SYSTEM_TYPES, entry.key)
  )
    return null
  const key = entry.key as keyof typeof NATIVE_SYSTEM_TYPES
  const seed = NATIVE_SYSTEM_TYPES[key]
  return entry.name_singular === seed[0] &&
    entry.name_plural === seed[1] &&
    entry.backing_table === seed[2] &&
    entry.description === `Native ${seed[0]} entity, projected read-only from public.${seed[2]}.`
    ? { key, seed }
    : null
}
type DirectoryState =
  | { state: 'loading' }
  | { state: 'error' }
  | { state: 'unavailable' }
  | { state: 'loaded'; entries: TypeEntry[] }

export default function DataModelPage() {
  const t = useTranslations('objects')
  const nativeLabels = useTranslations('boards.query.fieldPicker.nativeTypes')
  const router = useRouter()
  const [state, setState] = useState<DirectoryState>({ state: 'loading' })
  const [revision, setRevision] = useState(0)
  const [creating, setCreating] = useState(false)
  const [editing, setEditing] = useState<BoardEntityType | null>(null)
  const [archiving, setArchiving] = useState<BoardEntityType | null>(null)
  const [name, setName] = useState('')
  const [plural, setPlural] = useState('')
  const [pending, setPending] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)

  const typeName = (entry: BoardEntityType) => {
    const native = nativeSystemType(entry)
    return native ? nativeLabels(native.key) : entry.name_plural
  }
  const typeDescription = (entry: BoardEntityType) => {
    const native = nativeSystemType(entry)
    return native
      ? t('directory.nativeSystemDescription', { table: native.seed[2] })
      : entry.description
  }

  const typeText = (entry: BoardEntityType) => (
    <>
      {entry.icon ? (
        <span
          aria-hidden="true"
          className={cn(styles.typeIcon, getBoardOptionColorChoice(entry.color)?.className)}
        >
          <SaraIcon
            decorative
            name={OBJECT_ICONS[entry.icon as keyof typeof OBJECT_ICONS] ?? 'entity.file'}
            size="sm"
          />
        </span>
      ) : null}
      <span className={styles.text}>
        <span className={styles.name}>{typeName(entry)}</span>
        {entry.description ? (
          <span className={styles.description}>{typeDescription(entry)}</span>
        ) : null}
      </span>
    </>
  )
  const systemBadge = (locked: boolean) => (
    <Badge
      size="xs"
      icon="action.lock"
      aria-label={locked ? t('directory.systemLocked') : undefined}
      title={t('directory.systemLocked')}
    >
      {t('directory.system')}
    </Badge>
  )

  const activeEntries =
    state.state === 'loaded'
      ? state.entries.filter(({ entity_type }) => entity_type.status === 'active')
      : []
  const archivedEntries =
    state.state === 'loaded'
      ? state.entries.filter(({ entity_type }) => entity_type.status === 'archived')
      : []

  useEffect(() => {
    const controller = new AbortController()
    setState({ state: 'loading' })
    readObjectTypes(controller.signal)
      .then((response) => {
        if (controller.signal.aborted) return
        if (response.read_state !== 'loaded' || response.storage_state !== 'present') {
          setState({ state: 'unavailable' })
          return
        }
        setState({
          state: 'loaded',
          entries: response.data.entity_types.map(({ entity_type, fields }) => ({
            entity_type,
            fields,
          })),
        })
      })
      .catch(() => {
        if (!controller.signal.aborted) setState({ state: 'error' })
      })
    return () => controller.abort()
  }, [revision])

  async function saveName() {
    if (!editing || !name.trim() || !plural.trim()) return
    setPending(true)
    setProblem(null)
    try {
      await updateObjectType(editing.id, {
        expected_schema_version: editing.schema_version,
        name_singular: name.trim(),
        name_plural: plural.trim(),
      })
      setEditing(null)
      setRevision((current) => current + 1)
    } catch {
      setProblem(t('saveFailed'))
    } finally {
      setPending(false)
    }
  }

  async function confirmArchive() {
    if (!archiving) return
    setPending(true)
    setProblem(null)
    try {
      await archiveObjectType(archiving.id, archiving.schema_version)
      setArchiving(null)
      setRevision((current) => current + 1)
    } catch {
      setProblem(t('archiveFailed'))
    } finally {
      setPending(false)
    }
  }

  return (
    <SettingsPageFrame
      title={t('directory.title')}
      description={t('directory.description')}
      actions={<Button size="sm" onClick={() => setCreating(true)}>{t('directory.create')}</Button>}
    >
      {problem ? (
        <Alert tone="danger" density="compact" icon="status.danger" title={problem} />
      ) : null}
      {state.state === 'loading' ? (
        <Card flush>
          <div role="status" aria-label={t('loading')}>
            <SettingsGroupSkeleton rows={8} />
          </div>
        </Card>
      ) : null}
      {state.state === 'error' || state.state === 'unavailable' ? (
        <Card flush>
          <ErrorRow
            message={t(state.state === 'error' ? 'loadFailed' : 'unavailable')}
            retryLabel={t('retry')}
            onRetry={() => setRevision((current) => current + 1)}
          />
        </Card>
      ) : null}
      {state.state === 'loaded' ? (
        <Card flush>
          <ul className={styles.list} aria-label={t('directory.title')}>
            {activeEntries.map(({ entity_type: entry }) => (
              <li key={entry.id} className={styles.row}>
                <Link className={styles.link} href={`/objects/${encodeURIComponent(entry.key)}`}>
                  {typeText(entry)}
                  <LinkOpeningMark />
                </Link>
                {entry.entity_kind === 'system' ? (
                  systemBadge(true)
                ) : (
                  <span className={styles.actions}>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => {
                        setEditing(entry)
                        setName(entry.name_singular)
                        setPlural(entry.name_plural)
                        setProblem(null)
                      }}
                    >
                      {t('directory.rename')}
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => {
                        setArchiving(entry)
                        setProblem(null)
                      }}
                    >
                      {t('directory.archive')}
                    </Button>
                  </span>
                )}
              </li>
            ))}
          </ul>
          {archivedEntries.length > 0 ? (
            <section aria-labelledby="archived-object-types" className={styles.archived}>
              <h2 id="archived-object-types" className={styles.archivedTitle}>
                {t('directory.archivedTypes')}
              </h2>
              <ul aria-label={t('directory.archivedTypes')} className={styles.list}>
                {archivedEntries.map(({ entity_type: entry }) => (
                  <li key={entry.id} className={styles.row}>
                    <div className={styles.entry}>{typeText(entry)}</div>
                    {entry.entity_kind === 'system' ? systemBadge(false) : null}
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
        </Card>
      ) : null}
      <BoardCustomTypeDialog
        open={creating}
        onOpenChange={setCreating}
        onCreated={() => setRevision((current) => current + 1)}
        onCreatedType={(key) => router.push(`/objects/${encodeURIComponent(key)}`)}
        existingTypeKeys={
          state.state === 'loaded' ? state.entries.map(({ entity_type }) => entity_type.key) : []
        }
        source="object"
      />
      <AlertDialog
        open={editing !== null}
        onOpenChange={(next) => !next && !pending && setEditing(null)}
      >
        {editing ? (
          <AlertDialogContent
            title={t('directory.rename')}
            verb={t('directory.rename')}
            target={editing.name_singular}
            consequence={t('directory.renameHelp')}
            cancelLabel={t('cancel')}
            confirmLabel={t('save')}
            confirmDisabled={pending || !name.trim() || !plural.trim()}
            onConfirm={(event) => {
              event.preventDefault()
              void saveName()
            }}
          >
            <div className={styles.fields}>
              <Field label={t('directory.singular')}>
                <Input
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  maxLength={120}
                />
              </Field>
              <Field label={t('directory.plural')}>
                <Input
                  value={plural}
                  onChange={(event) => setPlural(event.target.value)}
                  maxLength={120}
                />
              </Field>
            </div>
          </AlertDialogContent>
        ) : null}
      </AlertDialog>
      <AlertDialog
        open={archiving !== null}
        onOpenChange={(next) => !next && !pending && setArchiving(null)}
      >
        {archiving ? (
          <AlertDialogContent
            title={t('directory.archive')}
            verb={t('directory.archive')}
            target={archiving.name_singular}
            consequence={t('directory.archiveHelp')}
            cancelLabel={t('cancel')}
            confirmLabel={t('directory.archive')}
            confirmDisabled={pending}
            onConfirm={(event) => {
              event.preventDefault()
              void confirmArchive()
            }}
          />
        ) : null}
      </AlertDialog>
    </SettingsPageFrame>
  )
}
