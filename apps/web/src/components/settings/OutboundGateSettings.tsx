'use client'

import { useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { AlertDialog, AlertDialogContent, RadioGroup, RadioGroupItem, Skeleton } from '@/design-system'
import { outboundGateApi, type OutboundGateMode, type OutboundGateState } from '@/lib/api/outbound-gate'
import { toast } from '@/lib/toast'
import styles from './OutboundGateSettings.module.css'
import { SettingsGroup } from './shared/SettingsControls'

const QUERY_KEY = ['settings', 'outbound-gate'] as const
const MODES: readonly OutboundGateMode[] = ['off', 'own_addresses_only', 'normal']

/** The mode that actually applies: an unreadable state acts as off, a missing row as normal. */
function effectiveMode(state: OutboundGateState): OutboundGateMode {
  if (!state.readable) return 'off'
  return state.mode ?? 'normal'
}

/**
 * Hard send gate (8.34): the human sets how far outgoing mail may go. Only a person changes it here;
 * SARA and agents have no way to. Switching to `normal` asks first, the two safer levels do not.
 */
export function OutboundGateSettings() {
  const t = useTranslations('settings.outboundGate')
  const locale = useLocale()
  const client = useQueryClient()
  const [confirming, setConfirming] = useState(false)
  const gate = useQuery({ queryKey: QUERY_KEY, queryFn: outboundGateApi.get, staleTime: 0 })
  const save = useMutation({
    mutationFn: (mode: OutboundGateMode) => outboundGateApi.set(mode),
    onSuccess: (state) => {
      client.setQueryData(QUERY_KEY, state)
      toast.confirmation({ title: t('saved') })
    },
    onError: () => toast.error({ title: t('saveFailed') }),
  })

  const state = gate.data
  const current = state ? effectiveMode(state) : undefined
  const choose = (value: string) => {
    const mode = MODES.find((candidate) => candidate === value)
    if (!mode || mode === current || save.isPending) return
    if (mode === 'normal') setConfirming(true)
    else save.mutate(mode)
  }
  const changed = state?.updated_at
    ? t('changedBy', {
        time: new Intl.DateTimeFormat(locale, {
          dateStyle: 'short',
          timeStyle: 'short',
          timeZone: 'Europe/Vienna',
        }).format(new Date(state.updated_at)),
      })
    : t('neverChanged')
  const notes = [
    state?.hard_off ? t('hardOff') : null,
    state && !state.readable ? t('unreadable') : null,
    changed,
  ].filter((note): note is string => Boolean(note))

  return (
    <SettingsGroup wrapDescription title={t('title')} description={t('description')} footnote={notes.join(' ')}>
      {gate.isPending ? (
        <div className={styles.modes}>
          <Skeleton size="lg" />
        </div>
      ) : (
        <RadioGroup
          aria-label={t('title')}
          value={current ?? ''}
          onValueChange={choose}
          loading={save.isPending}
          disabled={gate.isError}
          className={styles.modes}
        >
          {MODES.map((mode) => (
            <div key={mode} className={styles.mode}>
              <RadioGroupItem id={`outbound-gate-${mode}`} value={mode} aria-label={t(`modes.${mode}.label`)} />
              <label htmlFor={`outbound-gate-${mode}`} className={styles.text}>
                <span className={styles.label}>
                  {t(`modes.${mode}.label`)}
                </span>
                <span className={styles.hint}>
                  {t(`modes.${mode}.hint`)}
                </span>
              </label>
            </div>
          ))}
        </RadioGroup>
      )}
      <AlertDialog open={confirming} onOpenChange={setConfirming}>
        <AlertDialogContent
          title={t('confirm.title')}
          verb={t('confirm.verb')}
          target={t('confirm.target')}
          consequence={t('confirm.consequence')}
          cancelLabel={t('confirm.cancel')}
          confirmLabel={t('confirm.confirm')}
          onConfirm={() => save.mutate('normal')}
        />
      </AlertDialog>
    </SettingsGroup>
  )
}
