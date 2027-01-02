'use client'

import { useEffect, useState } from 'react'
import { useTranslations } from 'next-intl'
import {
  createCompanyMasterPlan,
  type CompanyMasterPlan,
  CompanyApiError,
} from '@/lib/api/companies'
import { notesApi, type Note } from '@/lib/api/notes'
import { NotesWorkspace } from '@/components/notes/NotesWorkspace'
import { loadAllNotes } from './CompanyNotesPanel'
import {
  Alert,
  AlertDialog,
  AlertDialogContent,
  Button,
  Card,
  PanelCard,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Skeleton,
  StateNotice,
} from '@/design-system'
import { PanelLoading } from './PanelParts'
import styles from './detail-panels.module.css'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

interface CompanyMasterPlanPanelProps {
  companyId: string
  resolvedPlan: CompanyMasterPlan | null
  loading: boolean
  loadFailed: boolean
  onEnsure: () => void
  onRefresh: () => Promise<void>
  onPlanChange: (plan: CompanyMasterPlan) => Promise<void>
}

export function CompanyMasterPlanPanel({
  companyId,
  resolvedPlan: plan,
  loadFailed,
  onEnsure: reload,
  onRefresh,
  onPlanChange,
}: CompanyMasterPlanPanelProps) {
  const t = useTranslations('crm.companiesWorkspace')
  const [error, setError] = useState<
    'load' | 'create' | 'assign' | 'bound' | 'changed' | 'restore' | null
  >(null)
  const [busy, setBusy] = useState(false)
  const [showExistingNotes, setShowExistingNotes] = useState(false)
  const [existingNotes, setExistingNotes] = useState<Note[] | null>(null)
  const [selectedNoteId, setSelectedNoteId] = useState('')
  const [showRebindConfirm, setShowRebindConfirm] = useState(false)
  useEffect(() => {
    setError(null)
    setExistingNotes(null)
    setShowExistingNotes(false)
    setSelectedNoteId('')
    setBusy(false)
  }, [companyId, plan])

  const openExistingNotes = async () => {
    setShowExistingNotes(true)
    if (existingNotes) return
    setBusy(true)
    setError(null)
    try {
      const notes = await loadAllNotes('company', companyId)
      const activeNotes = notes.filter((note) => note.status === 'active')
      setExistingNotes(activeNotes)
      setSelectedNoteId(activeNotes.find((note) => note.id !== plan?.note?.id)?.id || '')
    } catch {
      setError('assign')
    } finally {
      setBusy(false)
    }
  }

  const assignExistingNote = async (noteId = selectedNoteId) => {
    if (!noteId) return
    setSelectedNoteId(noteId)
    setShowRebindConfirm(true)
  }

  const confirmRebind = async () => {
    if (!selectedNoteId || !plan) return
    setBusy(true)
    setError(null)
    try {
      await onPlanChange(
        await createCompanyMasterPlan(companyId, selectedNoteId, plan.note?.id ?? null)
      )
      setShowRebindConfirm(false)
    } catch (failure) {
      if (failure instanceof CompanyApiError && failure.code === 'COMPANY_MASTER_PLAN_NOTE_BOUND') {
        setError('bound')
      } else if (
        failure instanceof CompanyApiError &&
        failure.code === 'COMPANY_MASTER_PLAN_CHANGED'
      ) {
        setError('changed')
        await onRefresh().catch(() => undefined)
        setShowRebindConfirm(false)
      } else setError('assign')
    } finally {
      setBusy(false)
    }
  }

  const restore = async () => {
    if (!plan?.note) return
    setBusy(true)
    setError(null)
    try {
      await notesApi.patchNote(plan.note.id, { status: 'active' })
      await onRefresh()
    } catch {
      setError('restore')
    } finally {
      setBusy(false)
    }
  }

  if (loadFailed || error === 'load') {
    return (
      <Card>
        <StateNotice
          kind="error"
          message={t('masterPlan.error')}
          action={{ label: t('masterPlan.retry'), onAction: reload }}
        />
      </Card>
    )
  }

  if (!plan) {
    return (
      <Card>
        <PanelLoading label={t('masterPlan.loading')} rows={4} />
      </Card>
    )
  }

  const selectedNote = existingNotes?.find((note) => note.id === selectedNoteId) ?? null
  const assignableNotes = existingNotes?.filter((note) => note.id !== plan.note?.id) ?? null
  const assignmentPanel =
    plan.state !== 'unavailable' ? (
      <div className={styles.planAssignment}>
        <strong>{t(plan.note ? 'masterPlan.rebindTitle' : 'masterPlan.chooseExisting')}</strong>
        {error === 'bound' || error === 'changed' || error === 'assign' ? (
          <Alert
            tone="danger"
            density="compact"
            description={t(
              error === 'bound'
                ? 'masterPlan.noteAlreadyBound'
                : error === 'changed'
                  ? 'masterPlan.planChanged'
                  : 'masterPlan.assignmentFailed'
            )}
          />
        ) : null}
        {!showExistingNotes ? (
          <Button variant="secondary" size="sm" onClick={openExistingNotes} disabled={busy}>
            {t(plan.note ? 'masterPlan.rebind' : 'masterPlan.chooseExisting')}
          </Button>
        ) : null}
        {showExistingNotes ? (
          <>
            {!existingNotes && busy ? (
              <span className={styles.planPicker} role="status" aria-busy="true">
                <span className="sr-only">{t('masterPlan.loadingNotes')}</span>
                <Skeleton />
              </span>
            ) : null}
            {!existingNotes && !busy ? (
              <Button variant="secondary" size="sm" onClick={openExistingNotes}>
                {t('masterPlan.retry')}
              </Button>
            ) : null}
            {assignableNotes?.length === 0 ? (
              <StateNotice kind="empty" message={t('masterPlan.noExistingNotes')} />
            ) : null}
            {assignableNotes && assignableNotes.length > 0 ? (
              <div className={styles.planPicker}>
                <Select value={selectedNoteId} onValueChange={setSelectedNoteId}>
                  <SelectTrigger size="sm" fill aria-label={t('masterPlan.chooseExisting')}>
                    <SelectValue placeholder={t('masterPlan.chooseExisting')} />
                  </SelectTrigger>
                  <SelectContent>
                    {assignableNotes.map((note) => (
                      <SelectItem key={note.id} value={note.id}>
                        {note.title}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => void assignExistingNote()}
                  disabled={busy || !selectedNoteId || selectedNoteId === plan.note?.id}
                >
                  {t(plan.note ? 'masterPlan.rebind' : 'masterPlan.assignExisting')}
                </Button>
              </div>
            ) : null}
          </>
        ) : null}
      </div>
    ) : null
  const rebindDialog = (
    <AlertDialog open={showRebindConfirm} onOpenChange={setShowRebindConfirm}>
      <AlertDialogContent
        title={t('masterPlan.confirmRebindTitle')}
        description={t('masterPlan.confirmRebindDescription', {
          current: plan.note
            ? `${plan.note.title} (${plan.note.id})`
            : t('masterPlan.noCurrentPlan'),
          next: selectedNote ? `${selectedNote.title} (${selectedNote.id})` : selectedNoteId,
        })}
        cancelLabel={t('masterPlan.cancel')}
        confirmLabel={t('masterPlan.confirmRebind')}
        confirmTone="primary"
        confirmLoading={busy}
        confirmDisabled={!selectedNoteId}
        onConfirm={(event) => {
          event.preventDefault()
          void confirmRebind()
        }}
      />
    </AlertDialog>
  )

  if (plan.state === 'none') {
    return (
      <Card className={styles.planState}>
        <StateNotice kind="empty" message={t('masterPlan.none')} />
        {assignmentPanel}
        {rebindDialog}
      </Card>
    )
  }

  if (plan.state === 'unavailable' || !plan.note) {
    return (
      <Card>
        <StateNotice kind="error" message={t('masterPlan.unavailable')} />
      </Card>
    )
  }

  if (plan.state === 'trashed') {
    return (
      <PanelCard
        title={plan.note.title}
        icon="entity.note"
        description={t('masterPlan.trashed')}
        actions={
          <Button variant="secondary" size="sm" onClick={restore} loading={busy}>
            {t('masterPlan.restore')}
          </Button>
        }
      >
        {error === 'restore' ? (
          <Alert tone="danger" density="compact" description={t('masterPlan.restoreFailed')} />
        ) : null}
        {assignmentPanel}
        {rebindDialog}
      </PanelCard>
    )
  }

  return (
    <PanelCard
      title={plan.note.title}
      icon="entity.note"
      description={
        <>
          {t('masterPlan.versionCount', { count: plan.note.version_count })}
          {' · '}
          {t('masterPlan.savedBy', {
            kind: t(`masterPlan.actor.${plan.note.last_saved_by.kind}`),
            name: plan.note.last_saved_by.name || t('masterPlan.unknownAuthor'),
          })}
          {plan.note.last_saved_at
            ? ` · ${formatDisplayStamp(null, plan.note.last_saved_at, undefined, { style: STAMP.full })}`
            : ''}
        </>
      }
    >
      <div className={styles.planEditor}>
        <NotesWorkspace
          fixedNoteId={plan.note.id}
          onFixedNoteTrashed={reload}
          fixedNoteAiUnavailable={t('masterPlan.aiProposalRequired')}
          fixedNoteCreateUnavailable={t('masterPlan.fixedNoteOnly')}
        />
      </div>
      {assignmentPanel}
      {rebindDialog}
    </PanelCard>
  )
}
