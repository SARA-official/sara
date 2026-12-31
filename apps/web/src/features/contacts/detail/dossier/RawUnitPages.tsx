'use client'

import { useEffect, useState, type ReactNode } from 'react'
import { useFormatter, useTranslations } from 'next-intl'
import {
  atomicContextUnits,
  getAtomicContextForSubject,
  getAtomicContextPage,
  type AtomicContextResponse,
  type AtomicContextResult,
} from '@/lib/api/atomic-context'
import local from './dossier.module.css'
import { DossierFold } from './DossierFold'
import { parsedTime } from './dossier-model'
import { LoadingRows, TextAction } from '../DetailBlocks'
import { Button, StateNotice } from '@/design-system'

type Unit = AtomicContextResponse['units'][number]

type Loaders = {
  contactId: string
  loadFirst?: typeof getAtomicContextForSubject
  loadNext?: typeof getAtomicContextPage
}

/**
 * Lazy, paged view of the existing AU4 read (`/api/atomic-context/:objectRefId`) for the contact's
 * own record; it never changes the wiki projection. Mounted by the fold only once it is opened.
 */
function RawUnitList({
  contactId,
  loadFirst = getAtomicContextForSubject,
  loadNext = getAtomicContextPage,
}: Loaders) {
  const t = useTranslations('crm.contactsV2.dossier')
  const format = useFormatter()
  const [context, setContext] = useState<AtomicContextResult | null>(null)
  const [units, setUnits] = useState<Unit[]>([])
  const [phase, setPhase] = useState<'loading' | 'ready' | 'error'>('loading')
  const [error, setError] = useState<string | null>(null)
  const [retry, setRetry] = useState(0)
  const [loadingMore, setLoadingMore] = useState(false)

  useEffect(() => {
    let active = true
    setPhase('loading')
    setContext(null)
    setUnits([])
    setError(null)
    void loadFirst({ objectType: 'contact', objectId: contactId })
      .then((result) => {
        if (!active) return
        setContext(result)
        setUnits(atomicContextUnits(result))
        setPhase('ready')
      })
      .catch((cause: unknown) => {
        if (!active) return
        setError(cause instanceof Error ? cause.message : t('rawUnitsError'))
        setPhase('error')
      })
    return () => {
      active = false
    }
  }, [contactId, loadFirst, retry, t])

  async function more() {
    if (!context?.continuation_ref || loadingMore) return
    const objectRefId = context.subject_refs[0]?.object_ref_id
    if (!objectRefId) {
      setError(t('rawUnitsError'))
      return
    }
    setLoadingMore(true)
    setError(null)
    try {
      const next = await loadNext(objectRefId, { after: context.continuation_ref, limit: 20 })
      if (next.unit_set_hash !== context.unit_set_hash) {
        setError(t('rawUnitsChanged'))
        return
      }
      setUnits((current) => [
        ...new Map(
          [...current, ...atomicContextUnits(next)].map((unit) => [unit.assertion.unit_id, unit])
        ).values(),
      ])
      setContext(next)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('rawUnitsError'))
    } finally {
      setLoadingMore(false)
    }
  }

  const waiting = phase === 'loading'
  return (
    <>
      {waiting ? <LoadingRows label={t('rawUnitsLoading')} /> : null}
      {phase === 'error' ? (
        <StateNotice
          kind="error"
          message={error ?? t('rawUnitsError')}
          action={{ label: t('retry'), onAction: () => setRetry((value) => value + 1) }}
        />
      ) : null}
      {phase === 'ready' && context ? (
        <>
          <p>
            {t('rawUnitsCoverage', {
              status: context.coverage.status,
              shown: units.length,
              omitted: context.omitted_count,
            })}
          </p>
          <p>{t('rawUnitsFreshness', { state: context.freshness.state })}</p>
          <ul className={local.rows}>
            {units.map(({ head, assertion }) => (
              <li key={assertion.unit_id}>
                <span className={local.rowId} title={assertion.unit_id}>
                  {assertion.unit_id.slice(0, 8)}
                </span>
                <span className={local.rowLine}>
                  <span>
                    {typeof assertion.value === 'string'
                      ? assertion.value
                      : JSON.stringify(assertion.value)}
                  </span>
                  <span className={local.rowSub}>
                    {`${assertion.label_key} · ${t('rawUnitMeta', {
                      id: assertion.unit_id,
                      version: head.head_version,
                      support: assertion.assessment.support_state,
                    })}`}
                  </span>
                </span>
                <span className={local.rowWhen}>
                  {parsedTime(assertion.observed_at) ? (
                    <time dateTime={assertion.observed_at} title={assertion.observed_at}>
                      {format.dateTime(new Date(assertion.observed_at), { dateStyle: 'medium' })}
                    </time>
                  ) : null}
                </span>
              </li>
            ))}
          </ul>
          {!units.length && context.coverage.status === 'complete' ? (
            <p>{t('rawUnitsEmpty')}</p>
          ) : null}
          {context.continuation_ref ? (
            <Button variant="neutral" size="sm" loading={loadingMore} onClick={() => void more()}>
              {t('rawUnitsMore')}
            </Button>
          ) : null}
        </>
      ) : null}
      {error && phase === 'ready' ? (
        <p role="alert">
          {error}{' '}
          <TextAction onClick={() => setRetry((value) => value + 1)}>{t('refresh')}</TextAction>
        </p>
      ) : null}
    </>
  )
}

/** The AU4 raw-unit pages behind a quiet fold; nothing is read until it is opened. */
export function RawUnitPages({
  label,
  hint,
  nested,
  ...loaders
}: Loaders & { label?: ReactNode; hint?: ReactNode; nested?: boolean }) {
  const t = useTranslations('crm.contactsV2.dossier')
  return (
    <DossierFold
      label={label ?? t('rawUnits')}
      hint={hint}
      nested={nested}
      testId="dossier-raw-units"
    >
      <RawUnitList {...loaders} />
    </DossierFold>
  )
}
