'use client'

import { useCallback, useEffect, useState } from 'react'

import {
  Card,
  Button,
  PanelCard,
  Table,
  TableBody,
  TableHead,
  TableHeader,
  TableRow,
} from '@/design-system'

import {
  MemoryInspectionApiError,
  getMemoryOverview,
  getMemoryUnits,
  listMemoryObjects,
  type MemoryObjectRow,
  type MemoryObjectType,
  type MemoryOverviewRow,
  type MemoryUnitsResult,
} from '@/lib/api/memory-inspection'
import { memoryObjectTypeLabel } from '@/components/settings/memory/memory-shared'
import { AtomicUnitRow } from './units/AtomicUnitRow'
import { PanelState, type PanelStateKind } from './units/PanelState'
import { UnitRepresentationSection } from './units/UnitRepresentationSection'
import { UnitRepresentationToggle } from './units/UnitRepresentationToggle'
import styles from './knowledge.module.css'

/**
 * Source -> object -> Unit, read-only.
 *
 * The whole point of the drill-down is that a user can follow a claim SARA holds back to the
 * thing it was read from, in words, without ever touching a prompt or a provider payload. Governed
 * corrections stay in Human Review; nothing here mutates anything.
 */

const OBJECT_PAGE_SIZE = 10
const UNIT_PAGE_SIZE = 50

function failureKindOf(error: unknown): PanelStateKind {
  if (error instanceof MemoryInspectionApiError) {
    if (error.kind === 'forbidden') return 'blocked'
    if (error.kind === 'disabled') return 'not_wired'
  }
  return 'failed'
}

function failureMessage(error: unknown, fallback: string): string {
  if (error instanceof MemoryInspectionApiError) {
    if (error.kind === 'forbidden') {
      return 'You are signed in, but this workspace does not let your role read stored memory. A workspace manager can.'
    }
    if (error.kind === 'disabled') {
      return 'Atomic memory reads are not switched on for this workspace, so there is nothing for me to read here yet.'
    }
    return error.message
  }
  return error instanceof Error ? error.message : fallback
}

function errorCode(error: unknown): string | null {
  return error instanceof MemoryInspectionApiError ? error.code : null
}

export interface KnowledgeUnitInspectorPanelProps {
  loadOverview?: typeof getMemoryOverview
  loadObjects?: typeof listMemoryObjects
  loadUnits?: typeof getMemoryUnits
}

export function KnowledgeUnitInspectorPanel({
  loadOverview = getMemoryOverview,
  loadObjects = listMemoryObjects,
  loadUnits = getMemoryUnits,
}: KnowledgeUnitInspectorPanelProps) {
  const [sources, setSources] = useState<MemoryOverviewRow[] | null>(null)
  const [sourceError, setSourceError] = useState<unknown>(null)

  const [selectedType, setSelectedType] = useState<MemoryObjectType | null>(null)
  const [objects, setObjects] = useState<MemoryObjectRow[] | null>(null)
  const [objectTotal, setObjectTotal] = useState(0)
  const [objectError, setObjectError] = useState<unknown>(null)

  const [selectedObject, setSelectedObject] = useState<MemoryObjectRow | null>(null)
  const [units, setUnits] = useState<MemoryUnitsResult | null>(null)
  const [unitError, setUnitError] = useState<unknown>(null)
  /** Which Unit's retrieval representations are open; at most one at a time, closed by default. */
  const [representationUnitId, setRepresentationUnitId] = useState<string | null>(null)

  const loadSources = useCallback(async () => {
    setSourceError(null)
    setSources(null)
    try {
      setSources(await loadOverview())
    } catch (caught) {
      setSourceError(caught)
    }
  }, [loadOverview])

  useEffect(() => {
    void loadSources()
  }, [loadSources])

  const openSource = useCallback(
    async (objectType: MemoryObjectType) => {
      setSelectedType(objectType)
      setSelectedObject(null)
      setUnits(null)
      setUnitError(null)
      setObjectError(null)
      setObjects(null)
      try {
        const page = await loadObjects({ objectType, limit: OBJECT_PAGE_SIZE })
        setObjects(page.objects)
        setObjectTotal(page.total)
      } catch (caught) {
        setObjectError(caught)
      }
    },
    [loadObjects]
  )

  const openObject = useCallback(
    async (row: MemoryObjectRow) => {
      setSelectedObject(row)
      setUnits(null)
      setUnitError(null)
      setRepresentationUnitId(null)
      try {
        setUnits(
          await loadUnits({
            objectType: row.object_type,
            objectId: row.object_id,
            limit: UNIT_PAGE_SIZE,
          })
        )
      } catch (caught) {
        setUnitError(caught)
      }
    },
    [loadUnits]
  )

  return (
    <PanelCard
      size="lg"
      data-testid="knowledge-unit-inspector"
      title="Sources and Units"
      description="Every source I read from, the objects that carry stored memory, and the individual Atomic Units behind them — value, evidence, and how sure I am. Read-only: corrections belong in Human Review."
    >
      {sourceError ? (
        <PanelState
          kind={failureKindOf(sourceError)}
          testId="knowledge-sources-state"
          message={failureMessage(sourceError, 'The source list could not be read.')}
          code={errorCode(sourceError)}
          onRetry={() => void loadSources()}
        />
      ) : sources === null ? (
        <PanelState
          kind="loading"
          testId="knowledge-sources-state"
          message="Reading which sources carry stored memory…"
        />
      ) : sources.length === 0 ? (
        <PanelState
          kind="empty"
          testId="knowledge-sources-state"
          message="No source has produced a stored Atomic Unit yet. The read path works — there is nothing in it."
        />
      ) : (
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 xl:grid-cols-3">
          {sources.map((source) => (
            <Card
              key={source.object_type}
              interactive
              size="sm"
              data-testid="knowledge-source-row"
              selected={selectedType === source.object_type}
              onActivate={() => void openSource(source.object_type)}
            >
              <div className={styles.strong}>{memoryObjectTypeLabel(source.object_type)}</div>
              <div className={`${styles.meta} text-sara-color-text-muted`}>
                {source.object_count} object{source.object_count === 1 ? '' : 's'} ·{' '}
                {source.unit_count} unit{source.unit_count === 1 ? '' : 's'}
              </div>
              <div className={`${styles.meta} text-sara-color-text-muted`}>
                {source.wiki_available
                  ? 'Has a wiki projection'
                  : 'No wiki projection for this type'}
              </div>
            </Card>
          ))}
        </div>
      )}

      {selectedType ? (
        <div
          className="space-y-2 border-t border-sara-color-border-quiet pt-4"
          data-testid="knowledge-object-list"
        >
          <h3 className={styles.strong}>{memoryObjectTypeLabel(selectedType)}</h3>
          {objectError ? (
            <PanelState
              kind={failureKindOf(objectError)}
              testId="knowledge-objects-state"
              message={failureMessage(objectError, 'The object list could not be read.')}
              code={errorCode(objectError)}
              onRetry={() => void openSource(selectedType)}
            />
          ) : objects === null ? (
            <PanelState
              kind="loading"
              testId="knowledge-objects-state"
              message="Reading the objects that carry units…"
            />
          ) : objects.length === 0 ? (
            <PanelState
              kind="empty"
              testId="knowledge-objects-state"
              message="No object of this type carries a stored unit yet."
            />
          ) : (
            <>
              <div className="flex flex-wrap gap-2">
                {objects.map((row) => (
                  <Button
                    variant="neutral"
                    aria-pressed={selectedObject?.object_id === row.object_id}
                    size="sm"
                    key={`${row.object_type}:${row.object_id}`}
                    data-testid="knowledge-object-row"
                    onClick={() => void openObject(row)}
                  >
                    {row.display_name} · {row.unit_count}
                  </Button>
                ))}
              </div>
              {objectTotal > objects.length ? (
                <p
                  className={`${styles.meta} text-sara-color-text-muted`}
                  data-testid="knowledge-object-truncation"
                >
                  Showing {objects.length} of {objectTotal}. The rest are bounded from this view;
                  open Settings → Memory for the full list.
                </p>
              ) : null}
            </>
          )}
        </div>
      ) : null}

      {selectedObject ? (
        <div
          className="space-y-2 border-t border-sara-color-border-quiet pt-4"
          data-testid="knowledge-unit-list"
        >
          {unitError ? (
            <PanelState
              kind={failureKindOf(unitError)}
              testId="knowledge-units-state"
              message={failureMessage(unitError, 'The unit list could not be read.')}
              code={errorCode(unitError)}
              onRetry={() => void openObject(selectedObject)}
            />
          ) : units === null ? (
            <PanelState
              kind="loading"
              testId="knowledge-units-state"
              message="Reading the units for this object…"
            />
          ) : units.units.length === 0 ? (
            <PanelState
              kind="empty"
              testId="knowledge-units-state"
              message="This object has no current unit I am allowed to read."
            />
          ) : (
            <>
              <p
                className={`${styles.meta} text-sara-color-text-muted`}
                data-testid="knowledge-unit-summary"
              >
                {units.units.length} unit{units.units.length === 1 ? '' : 's'} shown · read{' '}
                {units.context_status} · freshness {units.freshness_state}
                {units.excluded_count > 0 ? ` · ${units.excluded_count} excluded from wiki` : ''}
                {units.omitted_count > 0 ? ` · ${units.omitted_count} omitted by policy` : ''}
              </p>
              {units.limitations.length > 0 ? (
                <p
                  className={`${styles.mono} text-sara-color-text-muted`}
                  data-testid="knowledge-unit-limitations"
                >
                  limitations: {units.limitations.join(', ')}
                </p>
              ) : null}
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Label</TableHead>
                    <TableHead>Type</TableHead>
                    <TableHead>Value</TableHead>
                    <TableHead>Observed</TableHead>
                    <TableHead>State</TableHead>
                    <TableHead>Provenance</TableHead>
                    <TableHead>Indexing</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody
                  emptyColumnCount={7}
                  emptyState={{ state: 'empty', title: 'No units', description: null }}
                >
                  {units.units.map((unit, index) => (
                    <AtomicUnitRow
                      key={`${unit.unit_id}-${index}`}
                      unit={unit}
                      action={
                        <UnitRepresentationToggle
                          expanded={representationUnitId === unit.unit_id}
                          controls={`representations-${unit.unit_id}`}
                          onToggle={() =>
                            setRepresentationUnitId((current) =>
                              current === unit.unit_id ? null : unit.unit_id
                            )
                          }
                        />
                      }
                    />
                  ))}
                </TableBody>
              </Table>
              {representationUnitId ? (
                <Card size="sm">
                  <UnitRepresentationSection unitId={representationUnitId} />
                </Card>
              ) : null}
              {units.continuation_ref ? (
                <p
                  className={`${styles.meta} text-sara-color-text-muted`}
                  data-testid="knowledge-unit-truncation"
                >
                  More units exist beyond the first {units.units.length}. They are bounded from this
                  view; open Settings → Memory to page through all of them.
                </p>
              ) : null}
            </>
          )}
        </div>
      ) : null}
    </PanelCard>
  )
}
