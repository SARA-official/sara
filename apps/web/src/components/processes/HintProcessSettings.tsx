'use client'
import { useEffect, useRef, useState } from 'react'
import { useTranslations } from 'next-intl'
import { useAuth } from '@/lib/supabase/auth-context'
import { ACTIVE_WORKSPACE_CHANGE_EVENT } from '@/lib/active-workspace'
import { Alert, Button, Field, Skeleton, Textarea } from '@/design-system'
import { getCurrentTenant } from '@/lib/api/current-tenant'
import { isWorkspaceAdminTenant } from '@/components/settings/settings-route-policy'
import {
  getAiRuntimeProfiles,
  getAiRuntimeWorkloads,
  updateAiRuntimeProfile,
  type RuntimeProfile,
} from '@/lib/api/ai-runtime'
import styles from './processes.module.css'

type Workload = 'lagebild.hint_judgment' | 'lagebild.hint_semantics'
/** The instructions of the two hint steps. Their model is set by `WorkloadModelSettings` above. */
export function HintProcessSettings({
  workload,
  onChanged,
}: {
  workload: Workload
  onChanged?: () => void
}) {
  const { user, loading: authLoading } = useAuth()
  const scopeEpoch = useRef(0),
    loadSequence = useRef(0)
  const t = useTranslations('settings.processesPage.hintSettings'),
    native = workload === 'lagebild.hint_judgment'
  const [effective, setEffective] = useState<RuntimeProfile | null>(null),
    [instructions, setInstructions] = useState<Record<string, string>>({})
  const [admin, setAdmin] = useState(false),
    [loading, setLoading] = useState(true),
    [saving, setSaving] = useState(false),
    [error, setError] = useState<string | null>(null),
    [saved, setSaved] = useState(false)
  const keys = native
    ? [
        'appointment',
        'appointment_context',
        'marker',
        'holiday',
        'same_event',
        'related',
        'faithful',
      ]
    : ['instructions']
  async function load() {
    const scope = scopeEpoch.current,
      sequence = ++loadSequence.current
    const current = () => scope === scopeEpoch.current && sequence === loadSequence.current
    setLoading(true)
    setError(null)
    try {
      const allowed = isWorkspaceAdminTenant(await getCurrentTenant())
      if (!current()) return
      setAdmin(allowed)
      if (!allowed) return
      const [p, w] = await Promise.all([getAiRuntimeProfiles(), getAiRuntimeWorkloads()])
      if (!current()) return
      const resolution = w.data.workloads.find((row) => row.workload === workload)?.effective
      if (resolution?.status !== 'resolved') throw new Error(t('unavailable'))
      const profile = p.data.find((row) => row.id === resolution.profile_id)
      if (!profile) throw new Error(t('unavailable'))
      setEffective(profile)
      const effectiveFlags = resolution.editor_profile?.runtime_flags ?? profile.runtime_flags
      const values = native ? effectiveFlags.judgment_instructions : effectiveFlags
      setInstructions(
        Object.fromEntries(
          keys.map((key) => [
            key,
            typeof (values as any)?.[key] === 'string' ? (values as any)[key] : '',
          ])
        )
      )
    } catch (cause) {
      if (current()) setError(cause instanceof Error ? cause.message : t('unavailable'))
    } finally {
      if (current()) setLoading(false)
    }
  }
  useEffect(() => {
    const reset = () => {
      scopeEpoch.current++
      loadSequence.current++
      setEffective(null)
      setInstructions({})
      setAdmin(false)
      setError(null)
      setSaved(false)
      setSaving(false)
      setLoading(true)
    }
    reset()
    if (user?.id) void load()
    else setLoading(!!authLoading)
    const changed = () => {
      reset()
      if (user?.id) void load()
    }
    window.addEventListener(ACTIVE_WORKSPACE_CHANGE_EVENT, changed)
    return () => {
      scopeEpoch.current++
      loadSequence.current++
      window.removeEventListener(ACTIVE_WORKSPACE_CHANGE_EVENT, changed)
    }
  }, [workload, user?.id, authLoading])
  async function save() {
    const scope = scopeEpoch.current
    const assertCurrent = () => {
      if (scope !== scopeEpoch.current) throw new Error('Workspace changed')
    }
    if (!admin || !effective) return
    setSaving(true)
    setError(null)
    setSaved(false)
    try {
      // Refresh the current stored flags before merging the edited instruction fields.
      const fresh = (await getAiRuntimeProfiles()).data.find((profile) => profile.id === effective.id)
      assertCurrent()
      const flags = {
        ...(fresh?.runtime_flags ?? effective.runtime_flags),
        ...(native
          ? {
              judgment_instructions: {
                ...(((fresh?.runtime_flags ?? effective.runtime_flags)
                  .judgment_instructions as object) ?? {}),
                ...instructions,
              },
            }
          : { instructions: instructions.instructions }),
      }
      const profile = (await updateAiRuntimeProfile(effective.id, { runtime_flags: flags })).data
      assertCurrent()
      const actual = (await getAiRuntimeWorkloads()).data.workloads.find(
        (row) => row.workload === workload
      )?.effective
      if (
        actual?.status !== 'resolved' ||
        actual.profile_id !== profile.id
      )
        throw new Error(t('overridden'))
      assertCurrent()
      const actualFlags = actual.editor_profile?.runtime_flags
      const actualInstructions = native ? actualFlags?.judgment_instructions : actualFlags
      if (keys.some((key) => (actualInstructions as any)?.[key] !== instructions[key]))
        throw new Error(t('overridden'))
      await load()
      assertCurrent()
      setSaved(true)
      onChanged?.()
    } catch (cause) {
      if (scope === scopeEpoch.current)
        setError(cause instanceof Error ? cause.message : t('saveFailed'))
    } finally {
      setSaving(false)
    }
  }
  if (loading) {
    return (
      <div className={styles.form} role="status" aria-busy="true" aria-label={t('loading')}>
        <Skeleton />
        <Skeleton />
        <Skeleton size="lg" />
      </div>
    )
  }
  if (!admin && !error) return <p className={styles.text}>{t('adminRequired')}</p>
  return (
    <div className={styles.form} data-hint-process-settings={workload}>
      {error ? (
        <Alert tone="danger" density="compact" icon="status.error">
          <div className={styles.inline}>
            <span>{error}</span>
            <Button variant="neutral" size="xs" hitArea="always" onClick={() => void load()}>
              {t('retry')}
            </Button>
          </div>
        </Alert>
      ) : null}
      {effective && admin ? (
        <>
          <p className={styles.text}>{t(native ? 'nativeDescription' : 'compositionDescription')}</p>
          {keys.map((key) => (
            <Field key={key} label={t(`instructions.${key}`)}>
              <Textarea
                size="sm"
                autoGrow
                rows={native ? 3 : 6}
                value={instructions[key] ?? ''}
                disabled={saving}
                onChange={(event) =>
                  setInstructions((old) => ({ ...old, [key]: event.target.value }))
                }
              />
            </Field>
          ))}
          <div className={styles.actionRow}>
            <Button
              size="sm"
              loading={saving}
              disabled={
                saving ||
                keys.some((key) => !instructions[key]?.trim())
              }
              onClick={() => void save()}
            >
              {t('save')}
            </Button>
            {saved ? (
              <span className={styles.editorNotice} role="status">
                {t('saved')}
              </span>
            ) : null}
          </div>
        </>
      ) : null}
    </div>
  )
}
