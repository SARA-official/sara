'use client'

import { useState } from 'react'
import { useTranslations } from 'next-intl'

import {
  Alert,
  AlertDialog,
  AlertDialogContent,
  Button,
  Dialog,
  DialogContent,
  DialogFooter,
  Field,
  Textarea,
  cn,
} from '@/design-system'
import {
  correctMemorySubjectUnit,
  retractMemorySubjectUnit,
  type MemoryActionSubjectType,
} from '@/lib/api/memory-inspection'
import styles from '../AiSettings.module.css'

const CORRECTION_MAX_LENGTH = 4000

export function MemorySubjectUnitActions({
  subjectType,
  subjectId,
  unitId,
  onApplied,
}: {
  subjectType: MemoryActionSubjectType
  subjectId: string
  unitId: string
  onApplied: (kind: 'correct' | 'retract', unitId: string) => Promise<void>
}) {
  const t = useTranslations('settings.memoryInspection')
  const isSara = subjectType === 'tenant'
  const isPreference = subjectType === 'user'
  const [correctOpen, setCorrectOpen] = useState(false)
  const [retractOpen, setRetractOpen] = useState(false)
  const [correction, setCorrection] = useState('')
  const [correctionError, setCorrectionError] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [inFlight, setInFlight] = useState(false)

  async function run(kind: 'correct' | 'retract', action: () => Promise<void>) {
    setInFlight(true)
    setActionError(null)
    try {
      await action()
      setCorrectOpen(false)
      setRetractOpen(false)
      setCorrection('')
      await onApplied(kind, unitId)
    } catch {
      setActionError(t('actionFailed'))
    } finally {
      setInFlight(false)
    }
  }

  function submitCorrection() {
    const text = correction.trim()
    if (!text) {
      setCorrectionError(t('correctionRequired'))
      return
    }
    if (text.length > CORRECTION_MAX_LENGTH) {
      setCorrectionError(t('correctionTooLong', { max: CORRECTION_MAX_LENGTH }))
      return
    }
    setCorrectionError(null)
    void run('correct', () =>
      correctMemorySubjectUnit({ subjectType, subjectId, unitId, correctionText: text })
    )
  }

  return (
    <div className={styles.unitActionCell}>
      <div className={styles.unitActions} aria-busy={inFlight || undefined}>
        <Button
          size="sm"
          variant="ghost"
          disabled={inFlight}
          onClick={() => {
            setActionError(null)
            setCorrectOpen(true)
          }}
        >
          {t('correct')}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          disabled={inFlight}
          onClick={() => {
            setActionError(null)
            setRetractOpen(true)
          }}
        >
          {t('forget')}
        </Button>
      </div>
      {inFlight ? (
        <span className={styles.help} role="status">
          {t('applyingAction')}
        </span>
      ) : null}
      {actionError ? <Alert tone="danger" icon="status.error" description={actionError} /> : null}

      <Dialog open={correctOpen} onOpenChange={setCorrectOpen}>
        <DialogContent
          title={t(isSara ? 'correctSaraNote' : isPreference ? 'correctPreference' : 'correctUnit')}
          description={t(
            isSara
              ? 'correctSaraNoteDescription'
              : isPreference
                ? 'correctPreferenceDescription'
                : 'correctUnitDescription'
          )}
          closeLabel={t('cancelAction')}
        >
          <Field label={t('correctedSentence')} error={correctionError ?? undefined}>
            <Textarea
              id={`memory-correction-${unitId}`}
              value={correction}
              rows={5}
              maxLength={CORRECTION_MAX_LENGTH}
              onChange={(event) => setCorrection(event.target.value)}
            />
          </Field>
          {actionError ? (
            <p className={cn(styles.help, styles.danger)} role="alert">
              {actionError}
            </p>
          ) : null}
          <DialogFooter>
            <Button
              variant="ghost"
              size="sm"
              disabled={inFlight}
              onClick={() => setCorrectOpen(false)}
            >
              {t('cancelAction')}
            </Button>
            <Button size="sm" loading={inFlight} onClick={submitCorrection}>
              {t('saveCorrection')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <AlertDialog open={retractOpen} onOpenChange={setRetractOpen}>
        <AlertDialogContent
          title={t(isSara ? 'forgetSaraNote' : isPreference ? 'forgetPreference' : 'forgetUnit')}
          description={t('forgetUnitDescription')}
          cancelLabel={t('cancelAction')}
          confirmLabel={t('confirmForgetUnit')}
          confirmLoading={inFlight}
          onConfirm={() =>
            void run('retract', () => retractMemorySubjectUnit({ subjectType, subjectId, unitId }))
          }
        >
          {actionError ? (
            <p className={cn(styles.help, styles.danger)} role="alert">
              {actionError}
            </p>
          ) : null}
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
