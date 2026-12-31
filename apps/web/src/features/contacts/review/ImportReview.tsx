'use client'

import Link from 'next/link'
import { useEffect, useRef, useState } from 'react'
import { useSearchParams } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { useQueryClient } from '@tanstack/react-query'
import {
  Alert,
  AlertDialog,
  AlertDialogContent,
  Button,
  Card,
  SegmentedControl,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Skeleton,
  StateNotice,
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/design-system'
import {
  ContactsV2HttpError,
  confirmContactsImport,
  previewContactsImport,
  startContactsImport,
  updateContactsImportMapping,
  type ContactsImportJob,
} from '@/lib/api/contacts'
import { invalidateContactsReview } from '@/lib/queries/contacts'
import { importJobKey, useImportJob } from './review-queries'
import {
  importFailure,
  importFieldValues,
  importMessage,
  importTargetOptions,
  isKnownTarget,
  isMultiTarget,
  previewTargets,
  type ImportFailure,
} from './review-model'
import styles from './review.module.css'

/** `PreviewRow` in apps/core/src/services/contacts/imports/service.ts. */
type PreviewRow = {
  row: number
  original: Record<string, string>
  /** Every mapped value, `email_2`/`phone_3`… included. */
  fields: Record<string, string>
  duplicate_warning: string | null
  /** Why Core will skip the row: its address belongs to a deleted contact. */
  reason_code?: DeletedAddressReason
  /** The row's company is linked to an existing one of that name, or created. */
  company_match?: 'existing' | 'new'
}

/** `deletedAddressReason` in apps/core/src/services/contacts/lifecycle/service.ts. */
type DeletedAddressReason = 'contact_in_trash' | 'address_suppressed'

/**
 * `Outcome` in apps/core/src/services/contacts/imports/service.ts: Core records one per committed
 * row, including the created contact and the company it linked or created.
 */
export type RowOutcome = {
  row: number
  status: 'succeeded' | 'failed' | 'skipped'
  message?: string
  reason_code?: DeletedAddressReason
  contact_id?: string
  company_id?: string
  company_created?: boolean
}

/**
 * The job as Core's `dto()` returns it. The shared type in `lib/api/contacts` is older than this
 * read: the extra fields are Core-computed counts, and each one is used only when Core sent it.
 */
type ImportJob = ContactsImportJob & {
  filename?: string
  skipped?: number
  importable?: number
  companies?: { plan_new: number; plan_existing: number; created: number; linked: number }
}

type RowNote = {
  tone?: 'danger' | 'warning' | 'success'
  lines: string[]
  contactId?: string
  /** A deleted contact's address: the trash is where it can be restored. */
  trashLink?: boolean
}

/** Rows per preview page. Every row stays reachable through the pager; nothing is cut off. */
const PREVIEW_PAGE_SIZE = 50

/**
 * The mapping is sent back exactly as the user left it — including a target this build does not
 * know, which a newer Core set. Dropping one here would silently lose a column's destination.
 */
function cleanMapping(mapping: Record<string, string>) {
  return Object.fromEntries(Object.entries(mapping).filter(([, target]) => Boolean(target)))
}
const mappingKey = (mapping: Record<string, string>) =>
  JSON.stringify(Object.entries(cleanMapping(mapping)).sort(([a], [b]) => a.localeCompare(b)))

export function ImportReview() {
  const t = useTranslations('crm.contactsV2.review2.import')
  const tr = useTranslations('crm.contactsV2.review2')
  const client = useQueryClient()
  const fileInput = useRef<HTMLInputElement>(null)
  const searchParams = useSearchParams()
  // A bell entry links to the job it is about; the review opens exactly that result.
  const linkedJob = searchParams?.get('job') ?? null
  const [jobId, setJobId] = useState<string | null>(
    linkedJob && /^[0-9a-f-]{36}$/i.test(linkedJob) ? linkedJob : null
  )
  const [fileName, setFileName] = useState<string | null>(null)
  const [mapping, setMapping] = useState<Record<string, string>>({})
  const [savedKey, setSavedKey] = useState<string | null>(null)
  const [previewedKey, setPreviewedKey] = useState<string | null>(null)
  const [requestId, setRequestId] = useState<string | null>(null)
  const [busy, setBusy] = useState<'upload' | 'preview' | 'confirm' | null>(null)
  const [error, setError] = useState<ImportFailure | null>(null)
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [rowFilter, setRowFilter] = useState<'all' | 'attention'>('all')
  const [previewPage, setPreviewPage] = useState(1)
  const job = useImportJob(jobId)
  const current = job.data as ImportJob | undefined
  const preview = (current?.preview ?? []) as unknown as PreviewRow[]
  const currentKey = mappingKey(mapping)
  const confirmed = current ? current.status !== 'pending' : false
  const previewFresh = previewedKey === currentKey && preview.length > 0 && !confirmed
  // A job opened from a link brings its own mapping and file name; nothing is guessed for it.
  useEffect(() => {
    if (!current || savedKey !== null) return
    setMapping(current.mapping ?? {})
    setSavedKey(mappingKey(current.mapping ?? {}))
    setFileName(current.filename ?? null)
    if ((current.preview ?? []).length) setPreviewedKey(mappingKey(current.mapping ?? {}))
  }, [current, savedKey])
  // Every error Core recorded, grouped by row. Core fails a row at commit when any error carries its
  // row number (`confirm` in apps/core/src/services/contacts/imports/service.ts).
  const rowErrors = current?.row_errors ?? []
  const errorRows = new Map<number, string[]>()
  for (const rowError of rowErrors)
    errorRows.set(rowError.row, [...(errorRows.get(rowError.row) ?? []), rowError.message])
  // Errors whose line is no preview row (vCard lines outside a card, unclosed cards) are listed
  // separately, so none of them disappears.
  const previewRowNumbers = new Set(preview.map((row) => row.row))
  const fileErrors = rowErrors.filter((rowError) => !previewRowNumbers.has(rowError.row))
  const outcomes = new Map(
    ((current?.outcomes ?? []) as RowOutcome[]).map((outcome) => [outcome.row, outcome])
  )
  const localImportable = preview.filter(
    (row) => !errorRows.has(row.row) && !row.duplicate_warning
  ).length
  // Core counts what it will create; this page only falls back while an older Core omits it.
  const importable = typeof current?.importable === 'number' ? current.importable : localImportable
  const companies = current?.companies ?? null
  const needsAttention = (row: PreviewRow) =>
    confirmed
      ? outcomes.get(row.row)?.status !== 'succeeded'
      : errorRows.has(row.row) || Boolean(row.duplicate_warning)
  const attentionCount = preview.filter(needsAttention).length
  const visibleRows = rowFilter === 'attention' ? preview.filter(needsAttention) : preview
  const pageCount = Math.max(1, Math.ceil(visibleRows.length / PREVIEW_PAGE_SIZE))
  const shownPage = Math.min(previewPage, pageCount)
  const pageFrom = visibleRows.length ? (shownPage - 1) * PREVIEW_PAGE_SIZE + 1 : 0
  const pageTo = Math.min(shownPage * PREVIEW_PAGE_SIZE, visibleRows.length)
  const pageRows = visibleRows.slice(pageFrom ? pageFrom - 1 : 0, pageTo)
  // Only a single-value field is taken by one column; email and phone accept several.
  const used = new Set(Object.values(mapping).filter((target) => target && !isMultiTarget(target)))
  // The columns the preview shows come from the mapping Core previewed with, not from the editor.
  const columns = previewTargets(current?.mapping)
  const targetOptions = importTargetOptions(current?.mapping)
  const targetLabel = (target: string) =>
    isKnownTarget(target) ? t(`targets.${target}`) : t('targets.unknown', { target })

  function fail(nextError: unknown, fallback: string) {
    if (nextError instanceof ContactsV2HttpError)
      return setError(importFailure(nextError, fallback))
    setError({ key: fallback })
  }

  async function upload(file: File) {
    setError(null)
    setBusy('upload')
    setPreviewedKey(null)
    setRequestId(null)
    setPreviewPage(1)
    setRowFilter('all')
    try {
      const created = await startContactsImport(file)
      setJobId(created.job_id)
      setFileName(file.name)
      setMapping(created.mapping ?? {})
      setSavedKey(mappingKey(created.mapping ?? {}))
    } catch (nextError) {
      fail(nextError, 'uploadFailed')
    } finally {
      setBusy(null)
    }
  }

  /** One click: save a changed mapping, then ask Core for the preview it will commit. */
  async function runPreview() {
    if (!jobId) return
    setError(null)
    setBusy('preview')
    try {
      if (savedKey !== currentKey) {
        const saved = await updateContactsImportMapping(jobId, cleanMapping(mapping))
        setSavedKey(mappingKey(saved.mapping ?? {}))
      }
      await previewContactsImport(jobId)
      await job.refetch()
      setPreviewPage(1)
      setPreviewedKey(currentKey)
      // One id per preview: a retried confirm of the same preview is idempotent in Core.
      setRequestId(crypto.randomUUID())
    } catch (nextError) {
      fail(nextError, 'previewFailed')
    } finally {
      setBusy(null)
    }
  }

  async function confirm() {
    if (!jobId || !requestId) return
    const key = importJobKey(jobId)
    const showJob = (next: ContactsImportJob) => client.setQueryData(key, next)
    setBusy('confirm')
    try {
      // Core commits a bounded number of rows per call and hands the rest back as "running", so a
      // large file never sits on one open request. Calling again with the same request id
      // continues where the last call stopped; the counts come from the job, so what is shown
      // here is what was actually written.
      let result = await confirmContactsImport(jobId, requestId)
      setConfirmOpen(false)
      // Every answer goes into the job's cache entry, so the running line counts up from Core's
      // own numbers while the rest is being committed.
      showJob(result)
      while (result.status === 'running' && result.completed < result.total) {
        const next = await confirmContactsImport(jobId, requestId)
        showJob(next)
        // A call that commits nothing would loop for ever: stop and let the page show the state
        // the job is actually in, rather than spinning on it.
        if (next.completed <= result.completed) {
          result = next
          break
        }
        result = next
      }
      await Promise.all([job.refetch(), invalidateContactsReview(client)])
      // Core also records the finished import in the shell's bell. The shell owns that refresh
      // (its own minute poll); a migrated feature does not reach into the legacy provider.
    } catch (nextError) {
      setConfirmOpen(false)
      // Rows committed before the failure stay committed; the job keeps its counts and a second
      // confirm continues from there, so the message must not read as "nothing happened".
      fail(nextError, 'confirmFailed')
      await job.refetch()
    } finally {
      setBusy(null)
    }
  }

  function describe(message: string) {
    const known = importMessage(message)
    return known ? t(`rowMessage.${known.key}`, known.values) : message
  }

  /** Before commit: what Core will do with the row. After commit: what Core recorded for it. */
  function rowNote(row: PreviewRow): RowNote {
    if (confirmed) {
      const outcome = outcomes.get(row.row)
      if (!outcome)
        return {
          lines: [current?.status === 'running' ? t('outcome.waiting') : t('outcome.none')],
        }
      if (outcome.status === 'succeeded')
        return { tone: 'success', lines: [t('outcome.succeeded')], contactId: outcome.contact_id }
      if (outcome.reason_code)
        return {
          tone: 'warning',
          lines: [t(`deletedAddress.skipped.${outcome.reason_code}`)],
          trashLink: outcome.reason_code === 'contact_in_trash',
        }
      const reason = outcome.message ? describe(outcome.message) : null
      // Core's outcome carries the row's first error only; the others it recorded stay visible.
      const otherErrors =
        outcome.status === 'failed'
          ? (errorRows.get(row.row) ?? [])
              .filter((message) => message !== outcome.message)
              .map(describe)
          : []
      return {
        tone: outcome.status === 'failed' ? 'danger' : 'warning',
        lines: [
          reason ? t(`outcome.${outcome.status}`, { reason }) : t(`outcome.${outcome.status}Plain`),
          ...otherErrors,
        ],
      }
    }
    const errors = (errorRows.get(row.row) ?? []).map(describe)
    const warning = row.reason_code
      ? t(`deletedAddress.preview.${row.reason_code}`)
      : row.duplicate_warning
        ? describe(row.duplicate_warning)
        : null
    if (row.reason_code && !errors.length)
      return {
        tone: 'warning',
        lines: [warning!],
        trashLink: row.reason_code === 'contact_in_trash',
      }
    if (errors.length) return { tone: 'danger', lines: warning ? [...errors, warning] : errors }
    if (warning) return { tone: 'warning', lines: [warning] }
    return { lines: [t('rowReady')] }
  }

  /** The company column of one row: what Core will do with it, or what it did. */
  function companyCell(row: PreviewRow) {
    const name = row.fields.organization?.trim()
    if (!name) return <>—</>
    const outcome = outcomes.get(row.row)
    const note =
      confirmed && outcome?.status === 'succeeded' && outcome.company_id
        ? outcome.company_created
          ? t('company.created')
          : t('company.linked')
        : !confirmed && row.company_match && !needsAttention(row)
          ? row.company_match === 'existing'
            ? t('company.linksExisting')
            : t('company.createsNew')
          : null
    return (
      <>
        <span>{name}</span>
        {note ? (
          <span className={styles.cellNote}>
            {note}
            {outcome?.company_id ? (
              <Link
                className={styles.link}
                href={`/companies/${encodeURIComponent(outcome.company_id)}`}
              >
                {t('company.open')}
              </Link>
            ) : null}
          </span>
        ) : null}
      </>
    )
  }

  return (
    <section aria-labelledby="review-import-title">
      <h2 id="review-import-title" className="sr-only">
        {tr('tabs.import')}
      </h2>
      <p className={styles.intro}>{t('intro')}</p>
      <Card className={styles.panel} size="sm">
        <div className={styles.panelRow}>
          <p className={styles.panelText}>
            {fileName ? t('chosenFile', { name: fileName }) : t('fileHint')}
          </p>
          <Button
            variant="neutral"
            size="sm"
            leadingIcon="action.upload"
            disabled={busy !== null}
            onClick={() => fileInput.current?.click()}
          >
            {busy === 'upload' ? t('uploading') : fileName ? t('chooseOther') : t('chooseFile')}
          </Button>
          <input
            ref={fileInput}
            className="sr-only"
            type="file"
            tabIndex={-1}
            accept=".csv,.vcf,.vcard,text/csv,text/vcard"
            aria-label={t('chooseFileLabel')}
            disabled={busy !== null}
            onChange={(event) => {
              const file = event.target.files?.[0]
              event.target.value = ''
              if (file) void upload(file)
            }}
          />
        </div>
      </Card>

      {error ? (
        <Alert className={styles.notice} density="compact" tone="danger" role="alert">
          <div className={styles.noticeRow}>
            <span>{t(`errors.${error.key}`, error.values)}</span>
            <Button variant="ghost" size="sm" onClick={() => setError(null)}>
              {tr('dismissNotice')}
            </Button>
          </div>
        </Alert>
      ) : null}

      {jobId && job.isPending ? (
        <div className={styles.skeletons} role="status" aria-label={t('loadingJob')}>
          <Skeleton size="lg" />
          <Skeleton size="lg" />
        </div>
      ) : null}
      {jobId && job.isError ? (
        <Alert className={styles.notice} density="compact" tone="danger" role="alert">
          <div className={styles.noticeRow}>
            <span>{t('errors.jobMissing')}</span>
          </div>
        </Alert>
      ) : null}

      {current ? (
        <>
          {!confirmed ? (
            <>
              <h3 className={styles.sectionTitle}>{t('mappingTitle')}</h3>
              <p className={styles.intro}>
                {t('mappingHint')} {t('mappingMulti')}
              </p>
              <div className={styles.mapping}>
                {current.columns.map((column) => (
                  <MappingRow
                    key={column}
                    column={column}
                    value={mapping[column] ?? ''}
                    used={used}
                    options={targetOptions}
                    label={targetLabel}
                    onChange={(target) =>
                      setMapping((value) => {
                        const next = { ...value }
                        if (target) next[column] = target
                        else delete next[column]
                        return next
                      })
                    }
                  />
                ))}
              </div>
              <div className={styles.toolbar}>
                <Button
                  variant={previewFresh ? 'neutral' : 'primary'}
                  size="sm"
                  disabled={busy !== null}
                  onClick={() => void runPreview()}
                >
                  {busy === 'preview'
                    ? t('previewing')
                    : previewFresh
                      ? t('previewAgain')
                      : t('preview')}
                </Button>
                {previewedKey && previewedKey !== currentKey ? (
                  <span className={styles.state}>{t('mappingChanged')}</span>
                ) : null}
              </div>
            </>
          ) : null}

          {fileErrors.length ? (
            <>
              <h3 className={styles.sectionTitle}>
                {t('fileErrorsTitle')}{' '}
                <span className={styles.sectionCount}>{fileErrors.length}</span>
              </h3>
              <p className={styles.intro}>{t('fileErrorsHint')}</p>
              <ul className={styles.fileErrors} aria-label={t('fileErrorsTitle')}>
                {fileErrors.map((fileError, index) => (
                  <li key={`${fileError.row}-${index}`}>
                    {t('fileErrorLine', {
                      row: fileError.row,
                      message: describe(fileError.message),
                    })}
                  </li>
                ))}
              </ul>
            </>
          ) : null}

          {preview.length ? (
            <>
              <h3 className={styles.sectionTitle}>
                {confirmed ? t('resultTitle') : t('previewTitle')}{' '}
                {!confirmed ? (
                  <span className={styles.sectionCount}>
                    {t('previewCounts', {
                      ready: importable,
                      skipped: preview.length - importable,
                    })}
                    {companies && companies.plan_new + companies.plan_existing > 0
                      ? ` · ${t('previewCompanies', {
                          created: companies.plan_new,
                          linked: companies.plan_existing,
                        })}`
                      : ''}
                  </span>
                ) : null}
              </h3>
              <div className={styles.toolbar}>
                <SegmentedControl
                  semantics="group"
                  size="compact"
                  narrow="scroll"
                  label={t('filter.label')}
                  value={rowFilter}
                  options={[
                    { value: 'all', label: t('filter.all', { count: preview.length }) },
                    {
                      value: 'attention',
                      label: confirmed
                        ? t('filter.notCreated', { count: attentionCount })
                        : t('filter.attention', { count: attentionCount }),
                    },
                  ]}
                  onValueChange={(value) => {
                    setRowFilter(value as typeof rowFilter)
                    setPreviewPage(1)
                  }}
                  onReselect={() => setPreviewPage(1)}
                />
              </div>
              {pageRows.length ? (
                <div className={styles.tableWrap}>
                  <Table appearance="quiet">
                    <TableCaption visuallyHidden>
                      {confirmed ? t('resultTitle') : t('previewTitle')}
                    </TableCaption>
                    <TableHeader>
                      <TableRow>
                        <TableHead>{t('columns.row')}</TableHead>
                        {columns.map((target) => (
                          <TableHead key={target}>{targetLabel(target)}</TableHead>
                        ))}
                        <TableHead>{confirmed ? t('columns.result') : t('columns.note')}</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody
                      emptyColumnCount={columns.length + 2}
                      emptyState={{
                        state: 'empty',
                        title: t('filterEmpty'),
                        description: null,
                      }}
                    >
                      {pageRows.map((row) => {
                        const note = rowNote(row)
                        return (
                          <TableRow key={row.row}>
                            <TableCell>{row.row}</TableCell>
                            {columns.map((target) => {
                              const values = importFieldValues(row.fields, target)
                              return (
                                <TableCell key={target}>
                                  {target === 'organization' ? (
                                    companyCell(row)
                                  ) : values.length ? (
                                    values.map((value, index) => (
                                      <span key={index} className={styles.cellValue}>
                                        {value}
                                      </span>
                                    ))
                                  ) : (
                                    <>—</>
                                  )}
                                </TableCell>
                              )
                            })}
                            <TableCell>
                              <div className={styles.noteCell} data-tone={note.tone}>
                                {note.lines.map((line, index) => (
                                  <span key={index} className={styles.noteLine}>
                                    {line}
                                    {note.contactId && index === note.lines.length - 1 ? (
                                      <Link
                                        className={styles.link}
                                        href={`/contacts/${encodeURIComponent(note.contactId)}`}
                                        aria-label={t('outcome.openLabel', { row: row.row })}
                                      >
                                        {t('outcome.open')}
                                      </Link>
                                    ) : null}
                                    {note.trashLink && index === note.lines.length - 1 ? (
                                      <Link className={styles.link} href="/contacts?view=trash">
                                        {t('deletedAddress.openTrash')}
                                      </Link>
                                    ) : null}
                                  </span>
                                ))}
                              </div>
                            </TableCell>
                          </TableRow>
                        )
                      })}
                    </TableBody>
                  </Table>
                </div>
              ) : (
                <StateNotice
                  className={styles.empty}
                  kind="filteredEmpty"
                  message={confirmed ? t('filterEmptyResult') : t('filterEmpty')}
                />
              )}
              {visibleRows.length ? (
                <div className={styles.pager}>
                  <span>
                    {tr('range', { from: pageFrom, to: pageTo, total: visibleRows.length })}
                  </span>
                  {pageCount > 1 ? (
                    <div>
                      <Button
                        variant="neutral"
                        size="sm"
                        disabled={shownPage <= 1}
                        onClick={() => setPreviewPage(shownPage - 1)}
                      >
                        {tr('previous')}
                      </Button>
                      <Button
                        variant="neutral"
                        size="sm"
                        disabled={shownPage >= pageCount}
                        onClick={() => setPreviewPage(shownPage + 1)}
                      >
                        {tr('next')}
                      </Button>
                    </div>
                  ) : null}
                </div>
              ) : null}
            </>
          ) : null}

          {!confirmed && previewFresh ? (
            <div className={styles.cardFoot}>
              <span className={styles.state}>{t('confirmHint')}</span>
              <AlertDialog
                open={confirmOpen}
                onOpenChange={(next) => !busy && setConfirmOpen(next)}
              >
                <Button
                  size="sm"
                  disabled={busy !== null || importable === 0}
                  onClick={() => setConfirmOpen(true)}
                >
                  {t('import', { count: importable })}
                </Button>
                <AlertDialogContent
                  title={t('confirmTitle', { count: importable })}
                  verb={t('confirmVerb')}
                  target={
                    companies && companies.plan_new > 0
                      ? `${t('confirmTarget', {
                          ready: importable,
                          skipped: preview.length - importable,
                        })} ${t('confirmCompanies', { count: companies.plan_new })}`
                      : t('confirmTarget', {
                          ready: importable,
                          skipped: preview.length - importable,
                        })
                  }
                  consequence={t('confirmConsequence')}
                  cancelLabel={t('cancel')}
                  confirmLabel={busy === 'confirm' ? t('importing') : t('confirm')}
                  confirmDisabled={busy !== null}
                  onConfirm={(event) => {
                    event.preventDefault()
                    void confirm()
                  }}
                />
              </AlertDialog>
            </div>
          ) : null}

          {confirmed ? (
            <Alert
              className={styles.notice}
              density="compact"
              tone={
                current.status === 'complete'
                  ? 'success'
                  : current.status === 'running'
                    ? 'info'
                    : 'warning'
              }
              role="status"
            >
              <span>
                {current.status === 'running'
                  ? t('running', { completed: current.completed, total: current.total })
                  : `${t('finished', {
                      succeeded: current.succeeded,
                      failed: current.failed,
                      skipped:
                        typeof current.skipped === 'number'
                          ? current.skipped
                          : current.outcomes.filter((outcome) => outcome.status === 'skipped')
                              .length,
                    })}${
                      companies && companies.created + companies.linked > 0
                        ? ` ${t('resultCompanies', {
                            created: companies.created,
                            linked: companies.linked,
                          })}`
                        : ''
                    }`}
              </span>
            </Alert>
          ) : null}
        </>
      ) : null}
    </section>
  )
}

/** "Do not import this column" in the picker; an item value cannot be empty. */
const SKIP = '__skip__'

function MappingRow({
  column,
  value,
  used,
  options,
  label,
  onChange,
}: {
  column: string
  value: string
  used: Set<string>
  options: string[]
  label: (target: string) => string
  onChange: (target: string) => void
}) {
  const t = useTranslations('crm.contactsV2.review2.import')
  return (
    <>
      <span className={styles.mappingColumn} title={column}>
        {column}
      </span>
      <Select value={value || SKIP} onValueChange={(next) => onChange(next === SKIP ? '' : next)}>
        <SelectTrigger fill size="sm" aria-label={t('mapColumn', { column })}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem density="compact" value={SKIP}>
            {t('skipColumn')}
          </SelectItem>
          {options.map((target) => (
            <SelectItem
              key={target}
              density="compact"
              value={target}
              // Only single-value fields are taken; email and phone accept every column.
              disabled={!isMultiTarget(target) && used.has(target) && value !== target}
            >
              {label(target)}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </>
  )
}
