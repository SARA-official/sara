'use client'

import { useEffect, useMemo, useState } from 'react'
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import {
  Badge,
  Button,
  Card,
  OptionSelect,
  SaraIcon,
  SearchField,
  Skeleton,
  StatTile,
  StateNotice,
  Switch,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  cn,
  toast,
} from '@/design-system'
import {
  createAutomation,
  getAutomations,
  setAutomationWriteProtect,
  type AutomationListItem,
  type AutomationTriggerType,
} from '@/lib/api/automations'
import { WindowTopBar, windowTopBarStyles as topBar } from '@/components/layout/WindowTopBar'
import { ProcessesSection } from '@/components/processes/ProcessesSection'
import { RunInventorySection } from '@/components/processes/RunInventorySection'
import processStyles from '@/components/processes/processes.module.css'

type StatusFilter = 'all' | 'enabled' | 'disabled'
type SortKey = 'updated_at' | 'created_at' | 'name' | 'trigger' | 'status'
type SortDir = 'asc' | 'desc'

const DATE_FORMATTER = new Intl.DateTimeFormat(undefined, {
  dateStyle: 'medium',
  timeStyle: 'short',
})

function formatDate(value: string | null | undefined): string {
  if (!value) return 'n/a'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return 'n/a'
  return DATE_FORMATTER.format(date)
}

function triggerLabel(triggerType: AutomationTriggerType | null | undefined): string {
  if (!triggerType) return 'manual'
  return triggerType.replace('_', ' ')
}

/**
 * The saved automations and the entry to their builder: the content this page had before the
 * processes list was put above it. Function unchanged.
 */
function SavedAutomations() {
  const [automations, setAutomations] = useState<AutomationListItem[]>([])
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [creating, setCreating] = useState(false)
  const [loadFailure, setLoadFailure] = useState<string | null>(null)
  // A failed attempt stays in the page until the next one; a toast would be gone after seconds.
  const [actionFailure, setActionFailure] = useState<string | null>(null)
  const [togglingLocks, setTogglingLocks] = useState<Record<string, boolean>>({})

  const [query, setQuery] = useState('')
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all')
  const [sortKey, setSortKey] = useState<SortKey>('updated_at')
  const [sortDir, setSortDir] = useState<SortDir>('desc')

  const bootstrap = async ({ silent = false }: { silent?: boolean } = {}) => {
    if (silent) {
      setRefreshing(true)
    } else {
      setLoading(true)
    }
    setLoadFailure(null)
    setActionFailure(null)
    try {
      const items = await getAutomations()
      setAutomations(items)
    } catch (err) {
      setLoadFailure(err instanceof Error ? err.message : 'Failed to load workflows')
    } finally {
      setLoading(false)
      setRefreshing(false)
    }
  }

  useEffect(() => {
    void bootstrap()
  }, [])

  const createWorkflow = async () => {
    setCreating(true)
    setActionFailure(null)
    try {
      const result = await createAutomation({
        name: `Behavior ${new Date().toLocaleString()}`,
        description: 'New behavior',
        dry_run_only: true,
        enable_writes: false,
        trigger: { trigger_type: 'manual' },
        actions: [
          {
            action_type: 'system',
            system_action_key: 'timeline_query',
            inputs: {},
            outputs: {},
          },
        ],
        destinations: [{ destination_type: 'audit_only' }],
        guards: [{ guard_type: 'permission_check', config: {} }],
      })
      toast.success({ title: 'Behavior created' })
      await bootstrap({ silent: true })
      if (result?.automation?.id) {
        window.location.href = `/automations/${result.automation.id}/builder`
      }
    } catch (err) {
      setActionFailure(err instanceof Error ? err.message : 'Failed to create workflow')
    } finally {
      setCreating(false)
    }
  }

  const toggleWriteProtect = async (automation: AutomationListItem, enabled: boolean) => {
    setActionFailure(null)
    setTogglingLocks((prev) => ({ ...prev, [automation.id]: true }))
    try {
      await setAutomationWriteProtect(automation.id, enabled)
      await bootstrap({ silent: true })
      toast.success({ title: enabled ? 'Workflow write-protect enabled' : 'Workflow write-protect disabled' })
    } catch (err) {
      setActionFailure(err instanceof Error ? err.message : 'Failed to toggle write-protect')
    } finally {
      setTogglingLocks((prev) => ({ ...prev, [automation.id]: false }))
    }
  }

  const filteredAndSorted = useMemo(() => {
    const normalized = query.trim().toLowerCase()

    const filtered = automations.filter((automation) => {
      if (statusFilter === 'enabled' && !automation.is_enabled) return false
      if (statusFilter === 'disabled' && automation.is_enabled) return false

      if (!normalized) return true

      const haystack = [
        automation.name,
        automation.description || '',
        automation.trigger?.trigger_type || '',
        automation.trigger?.event_key || '',
      ]
        .join(' ')
        .toLowerCase()

      return haystack.includes(normalized)
    })

    const sorted = [...filtered].sort((a, b) => {
      let left = ''
      let right = ''

      if (sortKey === 'name') {
        left = a.name.toLowerCase()
        right = b.name.toLowerCase()
      } else if (sortKey === 'trigger') {
        left = (a.trigger?.trigger_type || 'manual').toLowerCase()
        right = (b.trigger?.trigger_type || 'manual').toLowerCase()
      } else if (sortKey === 'status') {
        left = a.is_enabled ? 'enabled' : 'disabled'
        right = b.is_enabled ? 'enabled' : 'disabled'
      } else if (sortKey === 'created_at') {
        left = a.created_at || ''
        right = b.created_at || ''
      } else {
        left = a.updated_at || ''
        right = b.updated_at || ''
      }

      if (left < right) return sortDir === 'asc' ? -1 : 1
      if (left > right) return sortDir === 'asc' ? 1 : -1
      return 0
    })

    return sorted
  }, [automations, query, sortDir, sortKey, statusFilter])

  const enabledCount = useMemo(
    () => automations.filter((item) => item.is_enabled).length,
    [automations]
  )

  // A refresh that fails keeps the rows that are already there and says so above them.
  const pageFailure = actionFailure ?? (automations.length > 0 ? loadFailure : null)

  return (
    <div className={processStyles.saved}>
      <div className={processStyles.savedLead}>
        <div>
          <h3 className={processStyles.subheading}>Behaviors</h3>
          <p className={processStyles.text}>Manage behaviors and open them in the visual builder.</p>
        </div>
        <Button
          size="sm"
          hitArea="always"
          leadingIcon="action.create"
          onClick={createWorkflow}
          loading={creating}
        >
          New Behavior
        </Button>
      </div>

      {pageFailure ? <StateNotice kind="error" message={pageFailure} /> : null}

      <div className={processStyles.savedTotals}>
        <StatTile size="sm" label="Total" value={automations.length} />
        <StatTile size="sm" label="Enabled" value={enabledCount} />
        <StatTile
          size="sm"
          label="Disabled"
          value={Math.max(automations.length - enabledCount, 0)}
        />
      </div>

      <Card flush>
        <div className={processStyles.savedFilters}>
          <div className={processStyles.invSearch}>
            <SearchField
              value={query}
              onChange={setQuery}
              placeholder="Search behaviors..."
              clearLabel="Clear search"
            />
          </div>
          <div className={processStyles.savedSelect}>
            <OptionSelect
              size="sm"
              aria-label="Status"
              value={statusFilter}
              onValueChange={(value) => setStatusFilter(value as StatusFilter)}
              options={[
                { value: 'all', label: 'All statuses' },
                { value: 'enabled', label: 'Enabled' },
                { value: 'disabled', label: 'Disabled' },
              ]}
            />
          </div>
          <div className={processStyles.savedSelect}>
            <OptionSelect
              size="sm"
              aria-label="Sort"
              value={sortKey}
              onValueChange={(value) => setSortKey(value as SortKey)}
              options={[
                { value: 'updated_at', label: 'Sort: Updated' },
                { value: 'created_at', label: 'Sort: Created' },
                { value: 'name', label: 'Sort: Name' },
                { value: 'trigger', label: 'Sort: Trigger' },
                { value: 'status', label: 'Sort: Status' },
              ]}
            />
          </div>
          <Button
            variant="neutral"
            size="sm"
            hitArea="always"
            leadingIcon="action.sortOrder"
            onClick={() => setSortDir((prev) => (prev === 'asc' ? 'desc' : 'asc'))}
          >
            {sortDir === 'asc' ? 'Ascending' : 'Descending'}
          </Button>
          <Button
            variant="neutral"
            size="sm"
            hitArea="always"
            leadingIcon="action.refresh"
            onClick={() => void bootstrap({ silent: true })}
            loading={refreshing}
          >
            Refresh
          </Button>
        </div>

        {loading ? (
          <div
            className={processStyles.loadingRows}
            role="status"
            aria-busy="true"
            aria-label="Behavior list"
          >
            {Array.from({ length: 5 }, (_, index) => (
              <Skeleton key={index} size="lg" />
            ))}
          </div>
        ) : loadFailure && automations.length === 0 ? (
          <div className={processStyles.loadingRows}>
            <StateNotice
              kind="error"
              message={loadFailure}
              action={{ label: 'Refresh', onAction: () => void bootstrap() }}
            />
          </div>
        ) : filteredAndSorted.length === 0 ? (
          <div className={processStyles.loadingRows}>
            <StateNotice
              kind={automations.length === 0 ? 'empty' : 'filteredEmpty'}
              message="No workflows found."
            />
          </div>
        ) : (
          <div className={processStyles.savedTable}>
            <Table stickyHeader density="compact" scrollLabel="Behavior list">
              <TableHeader>
                <TableRow>
                  <TableHead>Name</TableHead>
                  <TableHead>Trigger</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>Last Run</TableHead>
                  <TableHead>Updated</TableHead>
                  <TableHead>Action</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {filteredAndSorted.map((automation) => (
                  <TableRow key={automation.id}>
                    <TableCell>
                      <div className={processStyles.savedName}>
                        <div className={processStyles.nameLine}>
                          <span className={processStyles.name}>{automation.name}</span>
                          <span className={cn(processStyles.subline, processStyles.savedLock)}>
                            <SaraIcon
                              name={automation.write_protected ? 'action.lock' : 'action.unlock'}
                              size="xs"
                              decorative
                            />
                            {automation.write_protected ? 'Protected' : 'Editable'}
                          </span>
                        </div>
                        <div className={processStyles.subline}>
                          {automation.description || 'No description'}
                        </div>
                      </div>
                    </TableCell>
                    <TableCell>
                      <span className={processStyles.capitalize}>
                        {triggerLabel(automation.trigger?.trigger_type || null)}
                      </span>
                    </TableCell>
                    <TableCell>
                      <Badge
                        size="xs"
                        tone={automation.is_enabled ? 'success' : 'neutral'}
                        icon={automation.is_enabled ? 'status.success' : 'status.paused'}
                      >
                        {automation.is_enabled ? 'Enabled' : 'Disabled'}
                      </Badge>
                    </TableCell>
                    <TableCell>
                      <span className={processStyles.nowrap}>
                        {automation.last_run ? formatDate(automation.last_run.started_at) : 'Never'}
                      </span>
                    </TableCell>
                    <TableCell>
                      <span className={processStyles.nowrap}>
                        {formatDate(automation.updated_at)}
                      </span>
                    </TableCell>
                    <TableCell>
                      <div className={processStyles.savedActions}>
                        <span className={processStyles.savedLock}>
                          <Switch
                            flush
                            checked={Boolean(automation.write_protected)}
                            onCheckedChange={(checked) =>
                              void toggleWriteProtect(automation, checked)
                            }
                            disabled={Boolean(togglingLocks[automation.id])}
                            aria-label={`Toggle write-protect for ${automation.name}`}
                          />
                          <span>Lock</span>
                        </span>
                        <Button asChild size="xs" variant="neutral" hitArea="always">
                          <Link href={`/automations/${automation.id}/builder`}>Open Builder</Link>
                        </Button>
                      </div>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </Card>
    </div>
  )
}

/**
 * The canonical page for everything SARA runs: the built-in processes on top, the saved automations
 * of the older builder below.
 */
export default function ProcessesPage() {
  const t = useTranslations('settings.processesPage')
  const [count, setCount] = useState<number | null>(null)
  const tInventory = useTranslations('settings.runInventory')
  const [notRunning, setNotRunning] = useState<number | null>(null)

  return (
    <div data-processes-page>
      <div className={processStyles.band} data-window-top-bar>
        <WindowTopBar>
          <h1 className={topBar.title}>
            <span className={topBar.titleText}>{t('title')}</span>
            {count !== null ? <span className={topBar.titleCount}>{count}</span> : null}
          </h1>
          <span className={processStyles.bandSpacer} />
          <Button
            asChild
            variant="ghost"
            appearance="toolbar"
            leadingIcon="navigation.activity"
            foldLabel
          >
            <a href="#run-inventory" aria-label={tInventory('link')}>
              {notRunning === null ? tInventory('monitoring.unknown') : notRunning > 0
                ? tInventory('monitoring.stalled', { count: notRunning })
                : tInventory('monitoring.allRunning')}
            </a>
          </Button>
          <Button
            asChild
            variant="ghost"
            appearance="toolbar"
            leadingIcon="entity.workflow"
            foldLabel
          >
            <a href="#saved-automations" aria-label={t('savedLink')}>
              {t('savedLink')}
            </a>
          </Button>
        </WindowTopBar>
      </div>
      <ProcessesSection onCount={setCount} />
      <section
        id="run-inventory"
        aria-labelledby="run-inventory-heading"
        className={processStyles.anchor}
      >
        <h2 id="run-inventory-heading" className={processStyles.pageSection}>
          {tInventory('heading')}
        </h2>
        <RunInventorySection onCount={setNotRunning} />
      </section>
      <section
        id="saved-automations"
        aria-labelledby="saved-automations-heading"
        className={processStyles.anchor}
      >
        <h2 id="saved-automations-heading" className={processStyles.pageSection}>
          {t('savedHeading')}
        </h2>
        <SavedAutomations />
      </section>
    </div>
  )
}
