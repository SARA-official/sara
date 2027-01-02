'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import {
  Alert,
  Badge,
  Button,
  Card,
  Checkbox,
  CodeBlock,
  PanelCard,
  Progress,
  Skeleton,
  StatTile,
  StateNotice,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  useToast,
} from '@/design-system'
import type { IntegrationVisibilityResponse } from '@/lib/api/integrations'
import { getIntegrationsVisibility, importIntegrationContacts } from '@/lib/api/integrations'
import { resolveSyncRunProgress } from '@/lib/sync-run-progress'

import { CommunicationTransparencyCard } from './CommunicationTransparencyCard'

import { DashboardFrame } from './DashboardFrame'
import styles from './dashboard.module.css'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

function formatNumber(value: number): string {
  return new Intl.NumberFormat().format(value)
}

function formatBytes(bytes: number): string {
  if (!bytes) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let size = bytes
  let index = 0

  while (size >= 1024 && index < units.length - 1) {
    size /= 1024
    index += 1
  }

  return `${index === 0 ? size.toFixed(0) : size.toFixed(1)} ${units[index]}`
}

function formatTimestamp(value: string | null): string {
  if (!value) return '-'
  const parsed = new Date(value)
  if (Number.isNaN(parsed.getTime())) return value
  return formatDisplayStamp(null, parsed, undefined, { style: STAMP.full })
}

/** — see `resolveSyncRunProgress`: a percentage needs a real expected total. */
const readRunProgress = resolveSyncRunProgress

function providerLabel(provider: string): string {
  if (provider === 'google') return 'Google'
  if (provider === 'microsoft') return 'Microsoft 365'
  if (provider === 'imap') return 'IMAP'
  if (provider === 'sara') return 'SARA'
  return provider
}

function readAddress(value: unknown): string {
  if (!value) return '-'

  if (typeof value === 'string') {
    return value
  }

  if (Array.isArray(value)) {
    const first = value[0]
    if (!first) return '-'
    return readAddress(first)
  }

  if (typeof value === 'object') {
    const entry = value as Record<string, unknown>
    const email = entry.email
    const name = entry.name
    const address = entry.address

    if (typeof email === 'string' && email.length > 0) {
      if (typeof name === 'string' && name.length > 0) {
        return `${name} <${email}>`
      }
      return email
    }

    if (typeof address === 'string' && address.length > 0) {
      return address
    }
  }

  return '-'
}

function listPreview(value: unknown): string {
  if (!value) return '-'
  if (typeof value === 'string') return value

  if (Array.isArray(value)) {
    if (value.length === 0) return '-'
    const preview = value
      .slice(0, 2)
      .map((entry) => readAddress(entry))
      .join(', ')
    return value.length > 2 ? `${preview} +${value.length - 2}` : preview
  }

  if (typeof value === 'object') {
    return readAddress(value)
  }

  return '-'
}

function attendeePreview(value: unknown): string {
  if (!Array.isArray(value) || value.length === 0) {
    return '-'
  }

  const names = value
    .slice(0, 3)
    .map((entry) => {
      if (!entry || typeof entry !== 'object') return 'Unknown'
      const row = entry as Record<string, unknown>
      if (typeof row.name === 'string' && row.name.length > 0) return row.name
      if (typeof row.email === 'string' && row.email.length > 0) return row.email
      return 'Unknown'
    })
    .join(', ')

  return value.length > 3 ? `${names} +${value.length - 3}` : names
}

export function IntegrationVisibilityPage() {
  const [data, setData] = useState<IntegrationVisibilityResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [selectedContactIds, setSelectedContactIds] = useState<string[]>([])
  const [contactPreviewId, setContactPreviewId] = useState<string | null>(null)
  const [calendarPreviewId, setCalendarPreviewId] = useState<string | null>(null)
  const [mailPreviewId, setMailPreviewId] = useState<string | null>(null)
  const [importingMode, setImportingMode] = useState<'selected' | 'all' | null>(null)
  const requestIdRef = useRef(0)
  const requestControllerRef = useRef<AbortController | null>(null)
  const foregroundRequestIdRef = useRef<number | null>(null)
  const { toast } = useToast()

  const loadData = useCallback(async (showLoading: boolean = true) => {
    if (!showLoading && foregroundRequestIdRef.current !== null) return
    const requestId = requestIdRef.current + 1
    requestIdRef.current = requestId
    requestControllerRef.current?.abort()
    const controller = new AbortController()
    requestControllerRef.current = controller
    if (showLoading) {
      foregroundRequestIdRef.current = requestId
      setLoading(true)
    }
    setError(null)

    try {
      const response = await getIntegrationsVisibility(30, { signal: controller.signal })
      if (requestId !== requestIdRef.current) return
      setData(response)
    } catch (err) {
      if (controller.signal.aborted || requestId !== requestIdRef.current) return
      setError(err instanceof Error ? err.message : 'Failed to load integration visibility')
    } finally {
      if (showLoading && requestId === requestIdRef.current) {
        setLoading(false)
      }
      if (foregroundRequestIdRef.current === requestId) {
        foregroundRequestIdRef.current = null
      }
    }
  }, [])

  useEffect(() => {
    void loadData()
    return () => requestControllerRef.current?.abort()
  }, [loadData])

  useEffect(() => {
    let cancelled = false
    const timer = window.setInterval(() => {
      if (!cancelled) void loadData(false)
    }, 10000)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [loadData])

  useEffect(() => {
    if (!data) return

    if (!contactPreviewId && data.recent.contacts.length > 0) {
      setContactPreviewId(data.recent.contacts[0].id)
    }
    if (!calendarPreviewId && data.recent.calendar_events.length > 0) {
      setCalendarPreviewId(data.recent.calendar_events[0].id)
    }
    if (!mailPreviewId && data.recent.emails.length > 0) {
      setMailPreviewId(data.recent.emails[0].id)
    }

    const visibleContactSet = new Set(data.recent.contacts.map((row) => row.id))
    setSelectedContactIds((previous) => previous.filter((id) => visibleContactSet.has(id)))
  }, [data, contactPreviewId, calendarPreviewId, mailPreviewId])

  const toggleContactSelection = (contactId: string, checked: boolean) => {
    setSelectedContactIds((previous) => {
      if (checked) {
        if (previous.includes(contactId)) return previous
        return [...previous, contactId]
      }
      return previous.filter((id) => id !== contactId)
    })
  }

  const setAllVisibleContactsSelected = (selected: boolean) => {
    if (!data) return
    if (!selected) {
      setSelectedContactIds([])
      return
    }
    setSelectedContactIds(data.recent.contacts.map((row) => row.id))
  }

  const handleImportContacts = async (mode: 'selected' | 'all') => {
    if (!data) return

    if (mode === 'selected' && selectedContactIds.length === 0) {
      toast({
        title: 'No contacts selected',
        description: 'Select at least one contact before importing.',
        variant: 'destructive',
      })
      return
    }

    try {
      setImportingMode(mode)
      const result = await importIntegrationContacts({
        mode,
        ...(mode === 'selected' ? { external_contact_ids: selectedContactIds } : {}),
      })

      toast({
        title: 'CRM import completed',
        description: `${result.imported} imported, ${result.skipped} skipped, ${result.failed} failed.`,
      })

      if (result.failed > 0) {
        toast({
          title: 'Some contacts failed to import',
          description: result.errors[0]?.message || 'Check logs for details.',
          variant: 'destructive',
        })
      }

      setSelectedContactIds([])
      await loadData()
    } catch (importError) {
      toast({
        title: 'Import failed',
        description:
          importError instanceof Error ? importError.message : 'Failed to import contacts.',
        variant: 'destructive',
      })
    } finally {
      setImportingMode(null)
    }
  }

  const selectedContactPreview =
    data?.recent.contacts.find((row) => row.id === contactPreviewId) || null
  const selectedCalendarPreview =
    data?.recent.calendar_events.find((row) => row.id === calendarPreviewId) || null
  const selectedMailPreview = data?.recent.emails.find((row) => row.id === mailPreviewId) || null
  const allVisibleContactsSelected = Boolean(
    data &&
    data.recent.contacts.length > 0 &&
    data.recent.contacts.every((row) => selectedContactIds.includes(row.id))
  )

  if (loading) {
    return (
      <DashboardFrame title="Integration Data Visibility">
        <div
          className={styles.tiles}
          data-columns="5"
          role="status"
          aria-label="Loading integration visibility"
        >
          {[0, 1, 2, 3, 4].map((tile) => (
            <Card key={tile}>
              <div className={styles.stack}>
                <Skeleton size="xs" />
                <Skeleton size="sm" />
              </div>
            </Card>
          ))}
        </div>
        <Card>
          <div className={styles.stack}>
            {[0, 1, 2, 3, 4, 5].map((row) => (
              <Skeleton key={row} size="md" />
            ))}
          </div>
        </Card>
      </DashboardFrame>
    )
  }

  if (error || !data) {
    return (
      <DashboardFrame title="Integration Data Visibility">
        <Alert
          tone="danger"
          icon="status.error"
          title="Integration Visibility Unavailable"
          description={error || 'No data returned from the API.'}
        />
        <div>
          <Button size="sm" onClick={() => void loadData()}>
            Retry
          </Button>
        </div>
      </DashboardFrame>
    )
  }

  return (
    <DashboardFrame
      title="Integration Data Visibility"
      description={`Generated ${formatTimestamp(data.generated_at)} for tenant ${data.tenant_id}`}
      actions={
        <>
          <Button variant="neutral" size="sm" asChild>
            <Link href="/operations/knowledge">Open Knowledge View</Link>
          </Button>
          <Button variant="neutral" size="sm" asChild>
            <Link href="/operations/communication">Open Communication View</Link>
          </Button>
          <Button
            variant="neutral"
            size="sm"
            leadingIcon="action.refresh"
            onClick={() => void loadData()}
          >
            Refresh
          </Button>
        </>
      }
    >
      <div className={styles.tiles} data-columns="5">
        <StatTile label="Accounts" value={formatNumber(data.totals.accounts)} />
        <StatTile label="Contacts" value={formatNumber(data.totals.contacts)} />
        <StatTile label="Calendar Events" value={formatNumber(data.totals.calendar_events)} />
        <StatTile label="Email Messages" value={formatNumber(data.totals.email_messages)} />
        <StatTile label="Attachments" value={formatNumber(data.totals.email_attachments)} />
      </div>

      <CommunicationTransparencyCard />

      <PanelCard
        size="lg"
        title="Provider Summary"
        description="Counts per connected provider implementation"
      >
        {data.providers.length === 0 ? (
          <StateNotice kind="empty" message="No connected providers." />
        ) : (
          data.providers.map((provider) => (
            <div key={provider.provider} className={styles.providerRow}>
              <div>
                <p className={styles.meta}>Provider</p>
                <p className={styles.strong}>{providerLabel(provider.provider)}</p>
              </div>
              <div>
                <p className={styles.meta}>Accounts</p>
                <p className={styles.strong}>{formatNumber(provider.accounts_count)}</p>
              </div>
              <div>
                <p className={styles.meta}>Contacts</p>
                <p className={styles.strong}>{formatNumber(provider.contacts)}</p>
              </div>
              <div>
                <p className={styles.meta}>Events</p>
                <p className={styles.strong}>{formatNumber(provider.calendar_events)}</p>
              </div>
              <div>
                <p className={styles.meta}>Mail</p>
                <p className={styles.strong}>{formatNumber(provider.email_messages)}</p>
              </div>
            </div>
          ))
        )}
      </PanelCard>

      <PanelCard size="lg" title="Accounts" description="Per-account ingestion and sync totals">
        <div className={styles.scrollTable}>
          <Table density="compact">
            <TableHeader>
              <TableRow>
                <TableHead>Provider</TableHead>
                <TableHead>Account</TableHead>
                <TableHead>Status</TableHead>
                <TableHead numeric>Contacts</TableHead>
                <TableHead numeric>Events</TableHead>
                <TableHead numeric>Attendees</TableHead>
                <TableHead numeric>Messages</TableHead>
                <TableHead numeric>Attachments</TableHead>
                <TableHead>Last Sync</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.accounts.map((account) => (
                <TableRow key={account.id}>
                  <TableCell>{providerLabel(account.provider)}</TableCell>
                  <TableCell>
                    <div className={styles.cellName}>
                      <p className={styles.strong}>{account.label}</p>
                      <p className={styles.meta}>{account.email || '-'}</p>
                    </div>
                  </TableCell>
                  <TableCell>
                    <Badge
                      size="xs"
                      tone={account.status === 'active' ? 'success' : 'neutral'}
                      icon={account.status === 'active' ? 'status.success' : false}
                    >
                      {account.status}
                    </Badge>
                  </TableCell>
                  <TableCell numeric>{formatNumber(account.counts.contacts)}</TableCell>
                  <TableCell numeric>{formatNumber(account.counts.calendar_events)}</TableCell>
                  <TableCell numeric>{formatNumber(account.counts.calendar_attendees)}</TableCell>
                  <TableCell numeric>{formatNumber(account.counts.email_messages)}</TableCell>
                  <TableCell numeric>{formatNumber(account.counts.email_attachments)}</TableCell>
                  <TableCell>
                    {formatTimestamp(account.last_sync_finished_at || account.last_sync_started_at)}
                  </TableCell>
                </TableRow>
              ))}
              {data.accounts.length === 0 && (
                <TableRow>
                  <TableCell colSpan={9} className={styles.muted}>
                    No integration accounts found.
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </div>
      </PanelCard>

      <div className={styles.columns}>
        <PanelCard
          size="lg"
          title="Recent Contacts"
          description="Latest imported contacts + CRM import selection"
          actions={
            <div className={styles.actions}>
              <Button
                variant="neutral"
                size="sm"
                onClick={() => setAllVisibleContactsSelected(!allVisibleContactsSelected)}
              >
                {allVisibleContactsSelected ? 'Unselect Visible' : 'Select Visible'}
              </Button>
              <Button
                variant="neutral"
                size="sm"
                onClick={() => handleImportContacts('selected')}
                loading={importingMode === 'selected'}
                disabled={importingMode !== null || selectedContactIds.length === 0}
              >
                {`Import Selected (${selectedContactIds.length})`}
              </Button>
              <Button
                size="sm"
                onClick={() => handleImportContacts('all')}
                loading={importingMode === 'all'}
                disabled={importingMode !== null}
              >
                Import ALL to CRM
              </Button>
            </div>
          }
        >
          <div className={styles.scrollTable}>
            <Table density="compact">
              <TableHeader>
                <TableRow>
                  <TableHead>Pick</TableHead>
                  <TableHead>Provider</TableHead>
                  <TableHead>Name</TableHead>
                  <TableHead>Emails</TableHead>
                  <TableHead>Phones</TableHead>
                  <TableHead>Updated</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {data.recent.contacts.map((row) => (
                  <TableRow
                    key={row.id}
                    interactive
                    selected={row.id === contactPreviewId}
                    onClick={() => setContactPreviewId(row.id)}
                  >
                    <TableCell onClick={(event) => event.stopPropagation()}>
                      <Checkbox
                        size="sm"
                        checked={selectedContactIds.includes(row.id)}
                        onCheckedChange={(checked) =>
                          toggleContactSelection(row.id, checked === true)
                        }
                        aria-label={`Select contact ${row.display_name || row.id}`}
                      />
                    </TableCell>
                    <TableCell>{providerLabel(row.source_provider)}</TableCell>
                    <TableCell>{row.display_name || '-'}</TableCell>
                    <TableCell className={styles.cellTruncate}>{listPreview(row.emails)}</TableCell>
                    <TableCell className={styles.cellTruncate}>{listPreview(row.phones)}</TableCell>
                    <TableCell>{formatTimestamp(row.updated_at || row.ingested_at)}</TableCell>
                  </TableRow>
                ))}
                {data.recent.contacts.length === 0 && (
                  <TableRow>
                    <TableCell colSpan={6} className={styles.muted}>
                      No contact rows found.
                    </TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
          </div>

          <PanelCard tone="inset" as="h3" title="Contact Preview">
            {selectedContactPreview ? (
              <div className={styles.stack}>
                <div className={styles.kpis}>
                  <div>
                    <p className={styles.meta}>Name</p>
                    <p>{selectedContactPreview.display_name || '-'}</p>
                  </div>
                  <div>
                    <p className={styles.meta}>Provider</p>
                    <p>{providerLabel(selectedContactPreview.source_provider)}</p>
                  </div>
                  <div>
                    <p className={styles.meta}>Updated</p>
                    <p>
                      {formatTimestamp(
                        selectedContactPreview.updated_at || selectedContactPreview.ingested_at
                      )}
                    </p>
                  </div>
                </div>
                <CodeBlock label="Preview data" maxHeight="sm">
                  {JSON.stringify(selectedContactPreview, null, 2)}
                </CodeBlock>
              </div>
            ) : (
              <p className={styles.muted}>Select a contact row to preview.</p>
            )}
          </PanelCard>
        </PanelCard>

        <PanelCard
          size="lg"
          title="Recent Calendar Events"
          description="Events with attendee payload snapshot"
        >
          <div className={styles.scrollTable}>
            <Table density="compact">
              <TableHeader>
                <TableRow>
                  <TableHead>Provider</TableHead>
                  <TableHead>Event</TableHead>
                  <TableHead>When</TableHead>
                  <TableHead>Attendees</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {data.recent.calendar_events.map((row) => (
                  <TableRow
                    key={row.id}
                    interactive
                    selected={row.id === calendarPreviewId}
                    onClick={() => setCalendarPreviewId(row.id)}
                  >
                    <TableCell>{providerLabel(row.source_provider)}</TableCell>
                    <TableCell>
                      <div className={styles.cellName}>
                        <p className={styles.strong}>{row.title || '(Untitled event)'}</p>
                        <p className={styles.meta}>{row.location || '-'}</p>
                      </div>
                    </TableCell>
                    <TableCell>
                      {row.start_time ? formatTimestamp(row.start_time) : row.start_date || '-'}
                    </TableCell>
                    <TableCell className={styles.cellTruncate}>
                      {formatNumber(row.attendee_count)} | {attendeePreview(row.attendees)}
                    </TableCell>
                  </TableRow>
                ))}
                {data.recent.calendar_events.length === 0 && (
                  <TableRow>
                    <TableCell colSpan={4} className={styles.muted}>
                      No calendar rows found.
                    </TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
          </div>

          <PanelCard tone="inset" as="h3" title="Calendar Preview">
            {selectedCalendarPreview ? (
              <div className={styles.stack}>
                <div className={styles.kpis}>
                  <div>
                    <p className={styles.meta}>Title</p>
                    <p>{selectedCalendarPreview.title || '-'}</p>
                  </div>
                  <div>
                    <p className={styles.meta}>When</p>
                    <p>
                      {selectedCalendarPreview.start_time
                        ? formatTimestamp(selectedCalendarPreview.start_time)
                        : selectedCalendarPreview.start_date || '-'}
                    </p>
                  </div>
                  <div>
                    <p className={styles.meta}>Attendees</p>
                    <p>{formatNumber(selectedCalendarPreview.attendee_count)}</p>
                  </div>
                </div>
                <CodeBlock label="Preview data" maxHeight="sm">
                  {JSON.stringify(selectedCalendarPreview, null, 2)}
                </CodeBlock>
              </div>
            ) : (
              <p className={styles.muted}>Select a calendar row to preview.</p>
            )}
          </PanelCard>
        </PanelCard>
      </div>

      <div className={styles.columns}>
        <PanelCard size="lg" title="Recent Mail" description="Latest imported messages">
          <div className={styles.scrollTable}>
            <Table density="compact">
              <TableHeader>
                <TableRow>
                  <TableHead>Provider</TableHead>
                  <TableHead>Subject</TableHead>
                  <TableHead>From</TableHead>
                  <TableHead numeric>Attachments</TableHead>
                  <TableHead>Received</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {data.recent.emails.map((row) => (
                  <TableRow
                    key={row.id}
                    interactive
                    selected={row.id === mailPreviewId}
                    onClick={() => setMailPreviewId(row.id)}
                  >
                    <TableCell>{providerLabel(row.source_provider)}</TableCell>
                    <TableCell className={styles.cellTruncate}>{row.subject}</TableCell>
                    <TableCell className={styles.cellTruncate}>
                      {readAddress(row.from_addr)}
                    </TableCell>
                    <TableCell numeric>{formatNumber(row.attachment_count)}</TableCell>
                    <TableCell>{formatTimestamp(row.received_at || row.sent_at)}</TableCell>
                  </TableRow>
                ))}
                {data.recent.emails.length === 0 && (
                  <TableRow>
                    <TableCell colSpan={5} className={styles.muted}>
                      No email rows found.
                    </TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
          </div>

          <PanelCard tone="inset" as="h3" title="Mail Preview">
            {selectedMailPreview ? (
              <div className={styles.stack}>
                <div className={styles.kpis}>
                  <div>
                    <p className={styles.meta}>Subject</p>
                    <p>{selectedMailPreview.subject}</p>
                  </div>
                  <div>
                    <p className={styles.meta}>From</p>
                    <p>{readAddress(selectedMailPreview.from_addr)}</p>
                  </div>
                  <div>
                    <p className={styles.meta}>Received</p>
                    <p>
                      {formatTimestamp(
                        selectedMailPreview.received_at || selectedMailPreview.sent_at
                      )}
                    </p>
                  </div>
                </div>
                <CodeBlock label="Preview data" maxHeight="sm">
                  {JSON.stringify(selectedMailPreview, null, 2)}
                </CodeBlock>
              </div>
            ) : (
              <p className={styles.muted}>Select a mail row to preview.</p>
            )}
          </PanelCard>
        </PanelCard>

        <PanelCard
          size="lg"
          title="Recent Attachments"
          description="Attachment ingestion and DAM status"
        >
          <div className={styles.scrollTable}>
            <Table density="compact">
              <TableHeader>
                <TableRow>
                  <TableHead>Provider</TableHead>
                  <TableHead>Filename</TableHead>
                  <TableHead>Type</TableHead>
                  <TableHead numeric>Size</TableHead>
                  <TableHead>DAM</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {data.recent.attachments.map((row) => (
                  <TableRow key={row.id}>
                    <TableCell>{providerLabel(row.source_provider)}</TableCell>
                    <TableCell className={styles.cellTruncate}>
                      {row.filename || '(no filename)'}
                    </TableCell>
                    <TableCell>{row.mime_type || '-'}</TableCell>
                    <TableCell numeric>{formatBytes(row.size_bytes)}</TableCell>
                    <TableCell>
                      <Badge
                        size="xs"
                        tone={row.dam_ingest_status === 'ready' ? 'success' : 'neutral'}
                        icon={row.dam_ingest_status === 'ready' ? 'status.success' : false}
                      >
                        {row.dam_ingest_status}
                      </Badge>
                    </TableCell>
                  </TableRow>
                ))}
                {data.recent.attachments.length === 0 && (
                  <TableRow>
                    <TableCell colSpan={5} className={styles.muted}>
                      No attachment rows found.
                    </TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
          </div>
        </PanelCard>
      </div>

      <div className={styles.columns}>
        <PanelCard size="lg" title="Recent Sync Runs" description="Execution status and counters">
          <div className={styles.scrollTable}>
            <Table density="compact">
              <TableHeader>
                <TableRow>
                  <TableHead>Provider</TableHead>
                  <TableHead>Product</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead numeric>Items</TableHead>
                  <TableHead numeric>Errors</TableHead>
                  <TableHead>Progress</TableHead>
                  <TableHead>Started</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {data.recent.sync_runs.map((row) => {
                  const progress = readRunProgress(row.counters)
                  return (
                    <TableRow key={row.id}>
                      <TableCell>{providerLabel(row.source_provider || '-')}</TableCell>
                      <TableCell>{row.product}</TableCell>
                      <TableCell>
                        <Badge
                          size="xs"
                          tone={row.status === 'success' ? 'success' : 'neutral'}
                          icon={row.status === 'success' ? 'status.success' : false}
                        >
                          {row.status || 'running'}
                        </Badge>
                      </TableCell>
                      <TableCell numeric>{formatNumber(row.sync_item_count)}</TableCell>
                      <TableCell numeric>{formatNumber(row.sync_item_error_count)}</TableCell>
                      <TableCell>
                        {/* An absent expected total is reported as a count, not hidden behind a
                              dash and not dressed up as a percentage. */}
                        <div className={styles.cellProgress}>
                          <div className={styles.between}>
                            <span
                              className={progress.mode === 'unknown' ? styles.muted : undefined}
                            >
                              {progress.label}
                            </span>
                            {progress.percent !== null ? <span>{progress.percent}%</span> : null}
                          </div>
                          {progress.percent !== null ? (
                            <Progress
                              label="Sync progress"
                              statusText={`${progress.percent}%`}
                              value={progress.percent}
                              size="sm"
                              visuallyHiddenHeader
                            />
                          ) : null}
                          {progress.currentFolder ? (
                            <p className={styles.meta}>{progress.currentFolder}</p>
                          ) : null}
                        </div>
                      </TableCell>
                      <TableCell>{formatTimestamp(row.started_at)}</TableCell>
                    </TableRow>
                  )
                })}
                {data.recent.sync_runs.length === 0 && (
                  <TableRow>
                    <TableCell colSpan={7} className={styles.muted}>
                      No sync runs found.
                    </TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
          </div>
        </PanelCard>

        <PanelCard size="lg" title="Sync Item Errors" description="Latest per-item failures">
          <div className={styles.scrollTable}>
            <Table density="compact">
              <TableHeader>
                <TableRow>
                  <TableHead>Provider</TableHead>
                  <TableHead>Product</TableHead>
                  <TableHead>Entity</TableHead>
                  <TableHead>Source Object</TableHead>
                  <TableHead>Created</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {data.recent.sync_item_errors.map((row) => (
                  <TableRow key={row.id}>
                    <TableCell>{providerLabel(row.source_provider || '-')}</TableCell>
                    <TableCell>{row.product}</TableCell>
                    <TableCell>{row.entity_type}</TableCell>
                    <TableCell className={styles.cellTruncate}>{row.source_object_id}</TableCell>
                    <TableCell>{formatTimestamp(row.created_at)}</TableCell>
                  </TableRow>
                ))}
                {data.recent.sync_item_errors.length === 0 && (
                  <TableRow>
                    <TableCell colSpan={5} className={styles.muted}>
                      No sync item errors found.
                    </TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
          </div>
        </PanelCard>
      </div>

      <PanelCard size="lg" title="Diagnostics" description="Table availability and query warnings">
        <div className={styles.stack}>
          <div className={styles.badges}>
            {data.tables.available.map((table) => (
              <Badge size="xs" icon={false} key={`available-${table}`}>
                {table}
              </Badge>
            ))}
          </div>

          {data.tables.missing.length > 0 && (
            <Alert
              tone="warning"
              icon="status.warning"
              description={`Missing tables: ${data.tables.missing.join(', ')}`}
            />
          )}

          {data.query_errors.length > 0 && (
            <Alert tone="danger" icon="status.error">
              <div>
                {data.query_errors.map((err, index) => (
                  <p key={`${err.target}-${index}`}>
                    {err.target}: {err.message}
                  </p>
                ))}
              </div>
            </Alert>
          )}

          {data.tables.missing.length === 0 && data.query_errors.length === 0 && (
            <StateNotice kind="empty" message="No diagnostics warnings." />
          )}
        </div>
      </PanelCard>
    </DashboardFrame>
  )
}
