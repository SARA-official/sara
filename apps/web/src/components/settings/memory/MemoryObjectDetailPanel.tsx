'use client'

import { useTranslations } from 'next-intl'

import { useCallback, useEffect, useRef, useState } from 'react'

import type { ObjectWikiObjectType } from '@sara/contracts'
import { ObjectWikiBoundary } from '@/components/knowledge/ObjectWikiBoundary'
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
  Alert,
  Button,
  Card,
  PanelCard,
  Skeleton,
  StateNotice,
  Table,
  TableBody,
  TableHead,
  TableHeader,
  TableRow,
  ToastAction,
  cn,
  useToast,
} from '@/design-system'
import { useNarrowViewport } from '@/design-system/utilities'
import {
  MemoryInspectionApiError,
  getMemoryUnits,
  restoreMemorySubjectUnit,
  type MemoryObjectType,
  type MemoryUnitsResult,
} from '@/lib/api/memory-inspection'
import { AtomicUnitRow } from '@/components/knowledge/units/AtomicUnitRow'
import styles from '../AiSettings.module.css'
import { MemorySubjectUnitActions } from './MemoryUserUnitActions'

const PAGE_SIZE = 100

export interface MemoryObjectDetailPanelProps {
  objectType: MemoryObjectType
  objectId: string
  loadUnits?: typeof getMemoryUnits
}

function wikiObjectType(objectType: MemoryObjectType): ObjectWikiObjectType | null {
  return objectType === 'contact' || objectType === 'initiative' || objectType === 'user' ? objectType : null
}

/**
 * One object's memory, whole: every current Atomic Unit through the AU4 read path -- including
 * the units the wiki page hides, marked "excluded from wiki" -- and, where a wiki projection
 * exists for the type, the rendered wiki page itself via the production read-or-generate route.
 */
export function MemoryObjectDetailPanel({
  objectType,
  objectId,
  loadUnits = getMemoryUnits,
}: MemoryObjectDetailPanelProps) {
  const t = useTranslations('settings.memoryInspection')
  // Seven columns fit the settings frame only with the compact gaps; the phone stacks the entries as before.
  const phone = useNarrowViewport()
  const knowledge = useTranslations('knowledge')
  const { toast } = useToast()
  const pendingUndo = useRef<(() => Promise<void>) | null>(null)

  const [result, setResult] = useState<MemoryUnitsResult | null>(null)
  const [error, setError] = useState<{ message: string; code: string | null } | null>(null)
  const [loadingMore, setLoadingMore] = useState(false)
  const [actionApplied, setActionApplied] = useState(false)
  const [backgroundOpen, setBackgroundOpen] = useState(false)
  const backgroundStorageKey = `memory-background:${objectType}:${objectId}`
  useEffect(() => {
    try {
      setBackgroundOpen(localStorage.getItem(backgroundStorageKey) === 'true')
    } catch {}
  }, [backgroundStorageKey])

  const load = useCallback(async () => {
    setError(null)
    setResult(null)
    try {
      setResult(await loadUnits({ objectType, objectId, limit: PAGE_SIZE }))
    } catch (caught) {
      setError({
        message: t('theUnitListCouldNotBeLoaded'),
        code: caught instanceof MemoryInspectionApiError ? caught.code : null,
      })
    }
  }, [loadUnits, objectId, objectType, t])

  useEffect(() => {
    void load()
  }, [load])

  const loadMore = useCallback(async () => {
    if (!result?.continuation_ref) return
    setLoadingMore(true)
    try {
      const next = await loadUnits({
        objectType,
        objectId,
        limit: PAGE_SIZE,
        after: result.continuation_ref,
      })
      setResult({
        ...next,
        units: [...result.units, ...next.units],
        excluded_count: result.excluded_count + next.excluded_count,
      })
    } catch (caught) {
      setError({
        message: t('theUnitListCouldNotBeLoaded'),
        code: caught instanceof MemoryInspectionApiError ? caught.code : null,
      })
    } finally {
      setLoadingMore(false)
    }
  }, [loadUnits, objectId, objectType, result, t])

  const wikiType = result?.subject.wiki_available ? wikiObjectType(objectType) : null

  useEffect(() => {
    const clear = () => { pendingUndo.current = null }
    const keydown = (event: KeyboardEvent) => {
      const target = event.target instanceof Element ? event.target : null
      if (target?.closest('input, textarea, select, [contenteditable="true"]')) return clear()
      if ((event.ctrlKey || event.metaKey) && !event.shiftKey &&
          event.key.toLowerCase() === 'z' && pendingUndo.current) {
        event.preventDefault()
        const undo = pendingUndo.current
        pendingUndo.current = null
        void undo()
      } else if (!['Control', 'Meta', 'Shift', 'Alt'].includes(event.key)) clear()
    }
    window.addEventListener('keydown', keydown)
    window.addEventListener('pointerdown', clear, true)
    return () => {
      window.removeEventListener('keydown', keydown)
      window.removeEventListener('pointerdown', clear, true)
      clear()
    }
  }, [objectType, objectId])

  const reloadAfterAction = useCallback(async (kind: 'correct' | 'retract', unitId: string) => {
    pendingUndo.current = null
    if (kind === 'retract') {
      let restoring = false
      let restored = false
      const undo = async () => {
        if (restoring || restored) return
        restoring = true
        pendingUndo.current = null
        try {
          await restoreMemorySubjectUnit({ subjectType: objectType, subjectId: objectId, unitId })
          restored = true
          setResult(await loadUnits({ objectType, objectId, limit: PAGE_SIZE }))
          toast({ title: t('restored') })
        } catch {
          toast({ title: t('restoreFailed'), variant: 'destructive' })
        } finally {
          restoring = false
        }
      }
      pendingUndo.current = undo
      toast({
        title: t('retracted'), description: t('trashHint'), duration: 10000,
        action: <ToastAction altText={t('undo')} onClick={() => void undo()}>{t('undo')}</ToastAction>,
      })
    }
    const refreshed = await loadUnits({ objectType, objectId, limit: PAGE_SIZE })
    setResult(refreshed)
    setActionApplied(true)
  }, [loadUnits, objectId, objectType, t, toast])

  if (error && !result) {
    return (
      <Alert tone="danger" icon="status.error">
        <div className={styles.between}>
          <span>{error.message}</span>
          <Button variant="neutral" size="sm" leadingIcon="action.retry" onClick={() => void load()}>
            {t('retry')}
          </Button>
        </div>
      </Alert>
    )
  }

  if (!result) {
    return (
      <Card>
        <div className={styles.stack} role="status" aria-busy="true">
          <Skeleton size="sm" />
          <Skeleton size="lg" />
          <Skeleton size="lg" />
          <Skeleton size="lg" />
        </div>
      </Card>
    )
  }

  const limitations = [...new Set(result.limitations)]
  // Requirement and source-coverage checks describe the workspace, not this subject.
  const isBackground = (code: string) =>
    /^(REQUIREMENT_|SOURCE_COVERAGE_)/.test(code) ||
    code === 'LEGACY_UNVERSIONED_LINEAGE' ||
    ((objectType === 'user' || objectType === 'tenant') && code.startsWith('PREPARED_GENERATION_'))
  const backgroundLimitations = limitations.filter(isBackground)
  const objectLimitations = limitations.filter((code) => !isBackground(code))
  const limitationLabel = (code: string) =>
    knowledge.has(`wiki.limitation.${code}`)
      ? knowledge(`wiki.limitation.${code}`)
      : t('limitationUnknown')

  return (
    <div className={styles.sections} data-testid="memory-object-detail">
      <PanelCard
        size="lg"
        flush
        title={
          <>
            {t('atomicUnits')}{' '}
            {objectType === 'user'
              ? t('you')
              : objectType === 'tenant'
                ? t('sara')
                : result.subject.display_name}
          </>
        }
        description={
          <span data-testid="memory-detail-summary">
            {t('detailSummary', {
              count: result.units.length,
              freshness: t(`freshnessLabels.${result.freshness_state}`),
              read: t(`readLabels.${result.context_status}`),
            })}
            {result.excluded_count > 0
              ? t('excludedSummary', { count: result.excluded_count })
              : ''}
            {result.omitted_count > 0 ? t('omittedSummary', { count: result.omitted_count }) : ''}
          </span>
        }
        footer={
          result.continuation_ref ? (
            <Button
              variant="neutral"
              size="sm"
              loading={loadingMore}
              onClick={() => void loadMore()}
            >
              {t('loadMoreUnits')}
            </Button>
          ) : undefined
        }
      >
        {objectLimitations.length > 0 || backgroundLimitations.length > 0 || actionApplied ? (
          <div className={cn(styles.inset, styles.stackTight)}>
            {objectLimitations.length > 0 ? (
              <ul className={cn(styles.help, styles.plainList)} aria-label={t('limitations')}>
                {objectLimitations.map((code) => (
                  <li key={code}>{limitationLabel(code)}</li>
                ))}
              </ul>
            ) : null}
            {backgroundLimitations.length > 0 ? (
              <Accordion
                type="single"
                collapsible
                variant="plain"
                value={backgroundOpen ? 'background' : ''}
                onValueChange={(value) => {
                  const open = value === 'background'
                  setBackgroundOpen(open)
                  try {
                    localStorage.setItem(backgroundStorageKey, String(open))
                  } catch {}
                }}
              >
                <AccordionItem value="background">
                  <AccordionTrigger>{t('backgroundWork')}</AccordionTrigger>
                  <AccordionContent>
                    <ul className={cn(styles.help, styles.plainList)}>
                      {backgroundLimitations.map((code) => (
                        <li key={code}>{limitationLabel(code)}</li>
                      ))}
                    </ul>
                  </AccordionContent>
                </AccordionItem>
              </Accordion>
            ) : null}
            {actionApplied ? (
              <p className={styles.help} role="status">
                {objectType === 'tenant' ? t('saraActionApplied') : t('actionApplied')}
              </p>
            ) : null}
          </div>
        ) : null}
          {result.units.length === 0 ? (
            <div className={styles.inset}>
              <StateNotice kind="empty" message={t('nothingRemembered')} />
            </div>
          ) : (
            <Table
              className={cn('block md:table', styles.phoneEntries)}
              density={phone ? 'default' : 'compact'}
              rowAlign="top"
            >
              <TableHeader className="hidden md:table-header-group">
                <TableRow>
                  <TableHead>{t('label')}</TableHead>
                  <TableHead>{t('type')}</TableHead>
                  <TableHead className={styles.valueColumn}>{t('value')}</TableHead>
                  <TableHead>{t('observed')}</TableHead>
                  <TableHead>{t('state')}</TableHead>
                  <TableHead>{t('sourceAndForm')}</TableHead>
                  <TableHead>{t('actions')}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody
                className="block md:table-row-group"
                emptyColumnCount={7}
                emptyState={{ state: 'empty', title: t('nothingRemembered'), description: null }}
              >
                {result.units.map((unit, index) => (
                  <AtomicUnitRow
                    key={`${unit.unit_id}-${index}`}
                    unit={unit}
                    responsive
                    action={
                      <MemorySubjectUnitActions
                        subjectType={objectType}
                        subjectId={objectId}
                        unitId={unit.unit_id}
                        onApplied={reloadAfterAction}
                      />
                    }
                  />
                ))}
              </TableBody>
            </Table>
          )}
      </PanelCard>

      {wikiType ? (
        <ObjectWikiBoundary
          enabled
          objectType={wikiType}
          objectId={objectId}
          displayName={result.subject.display_name}
          legacyFallback={
            <Card>
              <p className={styles.help}>{t('theWikiPageIsNotAvailableForThisObject')}</p>
            </Card>
          }
        />
      ) : (
        <Card data-testid="memory-no-wiki">
          <p className={styles.help}>
            {t('noWikiProjectionExistsFor')} {t(`objectTypes.${objectType}`)}{' '}
            {t('yetTheUnitListAboveIsTheCompleteMemorySurfaceForThisObject')}
          </p>
        </Card>
      )}
    </div>
  )
}
