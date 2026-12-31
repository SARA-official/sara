import { createHash, randomUUID } from 'crypto'
import PDFDocument from 'pdfkit'
import { getDatabase } from '../config/database'
import { assetService, type EntityLinkInput } from './AssetService'
import { evidenceAssetHref, type EvidenceSource } from './evidence-research/evidenceSource'
import { noteService, type NoteLinkInput } from './NoteService'
import { taskService } from './TaskService'
import type { RequestActorContext } from './logging/types'
import { parseEvidenceResearchReportEntry, type EvidenceResearchReportEntry } from './evidence-research/ResearchStageContracts'

function reportStrings(value: unknown): string[] {
  return Array.isArray(value)
    ? [...new Set(value.filter((item): item is string => typeof item === 'string' && Boolean(item.trim())).map((item) => item.trim()))].sort()
    : []
}

function reportText(value: string): string {
  return value.replace(/&/gu, '&amp;').replace(/</gu, '&lt;').replace(/>/gu, '&gt;')
    .replace(/[\\`*_[\]{}()#+.!|]/gu, '\\$&').replace(/\r\n?/gu, '\n').replace(/\n/gu, '\n  ')
}

function reportSourceUrl(value: string | undefined): string | null {
  if (!value || /[\s\\\u0000-\u001f]/u.test(value)) return null
  if (!(value.startsWith('/') && !value.startsWith('//')) && !/^https?:\/\//iu.test(value)) return null
  return value.replace(/[()<>"'`]/gu, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`)
}

/** Complete persisted-event document. Answer-pack and chat projection limits do not apply here. */
export function assembleEvidenceResearchReport(input: {
  title: string
  language?: string
  findings: ReadonlyArray<{ summary_text?: string | null; source_refs?: string[]; metadata?: Record<string, unknown> }>
  /** Already authorized/resolved sources; evidence_ids must include the original ref for asset versions. */
  sources: EvidenceSource[]
  limitations: string[]
}): { markdown: string; source_refs: string[]; thread_ids: string[]; reviewed_thread_ids: string[]; message_ids: string[]; entry_count: number; limitations: string[] } {
  const german = (input.language ?? 'de').toLowerCase().split('-')[0] === 'de'
  const labels = german ? {
    entry: 'Eintrag', undated: 'Ohne Datum', unknownDate: 'Datum unbekannt', unknown: 'Unbekannt',
    date: 'Datum', participants: 'Beteiligte', topics: 'Themen', activity: 'Aktivität', service: 'Leistungsart',
    relevance: 'Relevanz', classification: 'Einordnung', finding: 'Überlieferter Befund',
    sources: 'Quelle', gaps: 'Lücken und Einschränkungen',
    noRef: 'Keine Quellenreferenz überliefert.', missingLink: 'Quellenlink nicht verfügbar',
  } : {
    entry: 'Entry', undated: 'Undated', unknownDate: 'Unknown date', unknown: 'Unknown',
    date: 'Date', participants: 'Participants', topics: 'Topics', activity: 'Activity', service: 'Service type',
    relevance: 'Relevance', classification: 'Classification', finding: 'Retained finding',
    sources: 'Sources', gaps: 'Gaps and limitations',
    noRef: 'No source reference retained.', missingLink: 'source link unavailable',
  }
  const limitations = new Set(input.limitations.filter(Boolean))
  const sourceByRef = new Map<string, EvidenceSource[]>()
  for (const source of input.sources) {
    if (source.kind === 'report' || source.purpose === 'result') continue
    for (const ref of new Set([`${source.kind}:${source.entity_id}`, ...source.evidence_ids])) {
      sourceByRef.set(ref, [...(sourceByRef.get(ref) ?? []), source])
    }
  }
  type RetainedEntry = {
    entry: EvidenceResearchReportEntry | null
    summary: string
    refs: Set<string>
    threads: Set<string>
    messages: Set<string>
    readComplete: boolean
    readLimitations: Set<string>
  }
  const retained = new Map<string, RetainedEntry>()
  for (const finding of input.findings) {
    const metadata = finding.metadata ?? {}
    const entry = parseEvidenceResearchReportEntry(metadata.report_entry)
    const summary = finding.summary_text ?? ''
    // Only identical retained event content is merged. Separate events in the same thread survive.
    const key = JSON.stringify(entry ?? { unstructured_finding: summary, source_refs: reportStrings(finding.source_refs) })
    const current = retained.get(key) ?? {
      entry, summary, refs: new Set<string>(), threads: new Set<string>(), messages: new Set<string>(),
      readComplete: true, readLimitations: new Set<string>(),
    }
    for (const ref of reportStrings(finding.source_refs)) current.refs.add(ref)
    for (const id of reportStrings([metadata.thread_id, ...reportStrings(metadata.thread_ids)])) current.threads.add(id)
    for (const id of reportStrings([metadata.message_id, ...reportStrings(metadata.message_ids)])) current.messages.add(id)
    for (const reason of reportStrings([metadata.read_limitation, ...reportStrings(metadata.read_limitations)])) current.readLimitations.add(reason)
    current.readComplete &&= metadata.source_read_complete === true
    retained.set(key, current)
  }
  const entries = [...retained.entries()].sort(([leftKey, left], [rightKey, right]) => {
    const leftDate = left.entry?.date ?? '9999-99-99'
    const rightDate = right.entry?.date ?? '9999-99-99'
    return leftDate < rightDate ? -1 : leftDate > rightDate ? 1 : leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0
  }).map(([, entry]) => entry)
  const lines = [`# ${reportText(input.title)}`, '']
  let previousMonth: string | null = null
  const allRefs = new Set<string>()
  const allThreads = new Set<string>()
  const reviewedThreads = new Set<string>()
  const allMessages = new Set<string>()
  for (const [index, retainedEntry] of entries.entries()) {
    const { entry, refs, threads, messages } = retainedEntry
    const label = `${labels.entry} ${index + 1}`
    const month = entry?.date?.slice(0, 7) ?? labels.undated
    if (month !== previousMonth) {
      lines.push(`## ${month}`, '')
      previousMonth = month
    }
    lines.push(`### ${entry?.date ?? labels.unknownDate} · ${label}`, '')
    if (entry) {
      for (const [field, value] of [
        [labels.date, entry.date ?? labels.unknown],
        [labels.participants, entry.participants.join('; ') || labels.unknown],
        [labels.topics, entry.topics.join('; ') || labels.unknown],
        [labels.activity, entry.activity], [labels.service, entry.service_type],
        [labels.relevance, entry.relevance], [labels.classification, entry.classification],
      ]) lines.push(`- **${field}:** ${reportText(value)}`)
      if (!entry.participants.length) limitations.add(`${label}: ${german ? 'Beteiligte sind unbekannt.' : 'participants are unknown.'}`)
      if (!entry.topics.length) limitations.add(`${label}: ${german ? 'Themen sind unbekannt.' : 'topics are unknown.'}`)
    } else {
      lines.push(`- **${labels.finding}:** ${reportText(retainedEntry.summary)}`)
      limitations.add(`${label}: ${german ? 'Strukturierter Berichtseintrag fehlt oder ist ungültig; der Befund bleibt ohne ergänzte Felder enthalten.' : 'structured report entry is missing or invalid; retained finding is included without inferred fields.'}`)
    }
    if (!entry?.date) limitations.add(`${label}: ${german ? 'Ein belegtes Datum ist unbekannt.' : 'evidence-backed date is unknown.'}`)
    if (!retainedEntry.readComplete) limitations.add(`${label}: ${german ? 'Das vollständige Lesen der Quelle ist nicht nachgewiesen.' : 'complete source read is not proven.'}`)
    if (!threads.size) limitations.add(`${label}: ${german ? 'Die tatsächliche Verlauf-Zuordnung ist nicht verfügbar.' : 'actual thread provenance is unavailable.'}`)
    for (const reason of retainedEntry.readLimitations) limitations.add(`${label}: ${reason}`)
    lines.push(`- **${labels.sources}:**`)
    if (!refs.size) {
      lines.push(`  - ${labels.noRef}`)
      limitations.add(`${label}: ${labels.noRef}`)
    }
    for (const ref of [...refs].sort()) {
      allRefs.add(ref)
      const links = [...new Set((sourceByRef.get(ref) ?? []).flatMap((source) => {
        const url = reportSourceUrl(source.url)
        return url ? [`[${reportText(source.title || `${labels.sources} (${labels.unknown})`)}](${url})`] : []
      }))].sort()
      if (links.length) for (const link of links) lines.push(`  - ${link}`)
      else {
        const sourceTitle = sourceByRef.get(ref)?.find((source) => source.title)?.title ?? `${labels.sources} (${labels.unknown})`
        lines.push(`  - ${reportText(sourceTitle)} · ${labels.missingLink}`)
        limitations.add(`${label}: ${labels.missingLink} ${german ? 'für' : 'for'} ${sourceTitle}.`)
      }
    }
    for (const thread of threads) allThreads.add(thread)
    for (const message of messages) allMessages.add(message)
    // Unioned provenance cannot associate a missing identity with one particular thread.
    // Admit the thread set only when every cited original source has canonical identity.
    if (retainedEntry.readComplete && refs.size > 0 && [...refs].every((ref) => sourceByRef.has(ref))) {
      for (const thread of threads) reviewedThreads.add(thread)
    }
    lines.push('')
  }
  if (!entries.length) limitations.add(german ? 'Keine überlieferten Aktivitätseinträge verfügbar.' : 'No retained activity entries are available.')
  lines.push(`## ${labels.gaps}`, '')
  const namedLimitations = [...limitations].sort()
  for (const limitation of namedLimitations) lines.push(`- ${reportText(limitation)}`)
  if (!namedLimitations.length) lines.push(german ? '- In den übergebenen Berichtsdaten wurden keine weiteren Lücken erfasst; die Vollständigkeit des Quellenbestands ergibt sich aus der Abdeckung des Recherchelaufs.' : '- No additional gaps were recorded in the supplied report data; corpus completeness is determined by the run coverage.')
  return {
    markdown: lines.join('\n').trim(), source_refs: [...allRefs].sort(),
    thread_ids: [...allThreads].sort(), reviewed_thread_ids: [...reviewedThreads].sort(),
    message_ids: [...allMessages].sort(), entry_count: entries.length, limitations: namedLimitations,
  }
}

export type EvidenceReportFormat = 'markdown' | 'pdf'

/** Exact task-result content committed by `create`, kept off the public JSON result. */
export const EVIDENCE_REPORT_TASK_RESULT_CONTENT = Symbol('evidenceReportTaskResultContent')

export interface EvidenceReportCreateInput {
  tenantId: string
  agentId: string
  userId?: string | null
  title?: string | null
  markdown: string
  formats?: EvidenceReportFormat[]
  sources?: EvidenceSource[]
  taskId?: string | null
  expectedTaskUpdatedAt?: string | null
  agentSessionId?: string | null
  agentSessionRunId?: string | null
  status?: 'draft' | 'final'
  /** Correct a generated report in place; reject intervening edits to its saved Markdown. */
  replaceNote?: { id: string; previousMarkdown: string }
}

export interface EvidenceReportArtifact {
  type: 'note' | 'pdf'
  title: string
  url: string
  created: boolean
  reused: boolean
  note_id?: string
  asset_id?: string
  asset_version_id?: string
  mime?: string
}

export interface EvidenceReportCreateResult {
  report: {
    title: string
    note_id: string
    note_url: string
    pdf_asset_id: string | null
    pdf_url: string | null
    task_result_id: string | null
    formats: EvidenceReportFormat[]
    source_count: number
    note_reused: boolean
    pdf_reused: boolean
  }
  artifacts: EvidenceReportArtifact[]
  sources: EvidenceSource[]
  [EVIDENCE_REPORT_TASK_RESULT_CONTENT]?: {
    title: string
    content: string | null
    content_json: unknown
  }
}

interface ExistingReportNote {
  id: string
  current_asset_id: string | null
  current_asset_version_id: string | null
}

function normalizeReportTitle(title: string | null | undefined): string {
  const value = (title || '').trim()
  return value ? value.slice(0, 180) : 'Evidence report'
}

function safeFilename(title: string, extension: string): string {
  const base =
    title
      .normalize('NFKD')
      .replace(/[^\w\s.-]/g, '')
      .replace(/\s+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^[.-]+|[.-]+$/g, '')
      .slice(0, 120) || 'evidence-report'
  return `${base}.${extension}`
}

function normalizeFormats(input: EvidenceReportFormat[] | undefined): EvidenceReportFormat[] {
  const values = input?.length ? input : ['markdown', 'pdf']
  const deduped = new Set<EvidenceReportFormat>()
  for (const format of values) {
    if (format === 'markdown' || format === 'pdf') {
      deduped.add(format)
    }
  }
  return deduped.size > 0 ? [...deduped] : ['markdown', 'pdf']
}

export function normalizeGeneratedReportMarkdown(markdown: string): string {
  const lines = markdown
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/g, ''))
  const output: string[] = []
  let pendingBlank = false
  let inFence = false

  for (const line of lines) {
    const fenceLine = /^\s*```/.test(line)

    if (!inFence && !line.trim()) {
      if (output.length > 0) {
        pendingBlank = true
      }
      continue
    }

    if (pendingBlank && output.length > 0) {
      output.push('')
      pendingBlank = false
    }

    output.push(line)

    if (fenceLine) {
      inFence = !inFence
    }
  }

  return output.join('\n').trim()
}

function checksumForBuffer(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex')
}

function checksumForText(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

function pdfTextFromMarkdownLine(line: string): string {
  return line
    .replace(/!\[([^\]]*)\]\(([^)]+)\)/g, '$1 ($2)')
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1 ($2)')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/_([^_]+)_/g, '$1')
    .trim()
}

function firstMarkdownUrl(line: string): string | null {
  const match = line.match(/!?\[[^\]]*\]\(([^)]+)\)/)
  const url = match?.[1]?.trim()
  return url || null
}

async function renderPdfFromMarkdown(input: { title: string; markdown: string }): Promise<Buffer> {
  const doc = new PDFDocument({
    size: 'A4',
    margin: 48,
    info: {
      Title: input.title,
      Creator: 'SARA',
    },
  })
  const chunks: Buffer[] = []
  const done = new Promise<Buffer>((resolve, reject) => {
    doc.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
    doc.on('end', () => resolve(Buffer.concat(chunks)))
    doc.on('error', reject)
  })

  doc.font('Helvetica-Bold').fontSize(18).text(input.title)
  doc.moveDown(0.8)

  const lines = input.markdown.replace(/\r\n/g, '\n').split('\n')
  for (const rawLine of lines) {
    const line = rawLine.trimEnd()
    const heading = line.match(/^(#{1,6})\s+(.*)$/)
    const bullet = line.match(/^[-*]\s+(.*)$/)
    const ordered = line.match(/^\d+\.\s+(.*)$/)

    if (!line.trim()) {
      doc.moveDown(0.45)
      continue
    }

    if (heading) {
      const level = heading[1].length
      const link = firstMarkdownUrl(heading[2])
      doc
        .font('Helvetica-Bold')
        .fontSize(level <= 1 ? 16 : level === 2 ? 13 : 11)
        .text(pdfTextFromMarkdownLine(heading[2]), {
          paragraphGap: 3,
          ...(link ? { link, underline: true } : {}),
        })
      doc.moveDown(0.25)
      continue
    }

    if (bullet || ordered) {
      const content = (bullet || ordered)?.[1] || line
      const link = firstMarkdownUrl(content)
      doc
        .font('Helvetica')
        .fontSize(10)
        .text(`- ${pdfTextFromMarkdownLine(content)}`, {
          indent: 12,
          paragraphGap: 2,
          ...(link ? { link, underline: true } : {}),
        })
      continue
    }

    const link = firstMarkdownUrl(line)
    doc
      .font('Helvetica')
      .fontSize(10)
      .text(pdfTextFromMarkdownLine(line), {
        paragraphGap: 3,
        lineGap: 2,
        ...(link ? { link, underline: true } : {}),
      })
  }

  doc.end()
  return done
}

function dedupeSources(sources: EvidenceSource[] | undefined): EvidenceSource[] {
  const deduped = new Map<string, EvidenceSource>()
  for (const source of sources ?? []) {
    const key = `${source.kind}:${source.entity_id}:${source.url ?? ''}:${source.title}`
    if (deduped.has(key)) continue
    deduped.set(key, source)
  }
  return [...deduped.values()]
}

function markdownWithSourceUrls(markdown: string, sources: EvidenceSource[]): string {
  const missingSources = sources.filter((source) => source.url && !markdown.includes(source.url))
  if (missingSources.length === 0) return markdown

  return [
    markdown,
    '',
    '## Source URLs',
    '',
    ...missingSources.map((source) => `- [${source.title.replace(/\]/g, '\\]')}](${source.url})`),
  ].join('\n')
}

function evidenceSourcesToNoteLinks(sources: EvidenceSource[]): NoteLinkInput[] {
  const links: NoteLinkInput[] = []
  const seen = new Set<string>()
  for (const source of sources) {
    if (!source.entity_type || !source.entity_id) continue
    const linkType: NoteLinkInput['link_type'] =
      source.entity_type === 'asset' ? 'attachment' : 'source'
    const key = `${source.entity_type}:${source.entity_id}:${linkType}`
    if (seen.has(key)) continue
    seen.add(key)
    links.push({
      entity_type: source.entity_type,
      entity_id: source.entity_id,
      link_type: linkType,
      created_by: 'ai_employee',
      confidence_score: null,
    })
  }
  return links
}

function evidenceSourcesToAssetLinks(sources: EvidenceSource[]): EntityLinkInput[] {
  const links: EntityLinkInput[] = []
  const seen = new Set<string>()
  for (const source of sources) {
    if (!source.entity_type || !source.entity_id) continue
    const key = `${source.entity_type}:${source.entity_id}`
    if (seen.has(key)) continue
    seen.add(key)
    links.push({
      entity_type: source.entity_type,
      entity_id: source.entity_id,
    })
  }
  return links
}

class EvidenceReportService {
  private async findExistingReportNote(input: {
    tenantId: string
    title: string
    markdownChecksum: string
  }): Promise<ExistingReportNote | null> {
    const db = getDatabase()
    const row = await db
      .selectFrom('notes as n')
      .innerJoin('asset_versions as av', 'av.id', 'n.current_asset_version_id')
      .select(['n.id', 'n.current_asset_id', 'n.current_asset_version_id'])
      .where('n.tenant_id', '=', input.tenantId)
      .where('n.title', '=', input.title)
      .where('n.status', '!=', 'deleted')
      .where('n.deleted_at', 'is', null)
      .where('av.checksum', '=', input.markdownChecksum)
      .where('av.deleted_at', 'is', null)
      .orderBy('n.created_at', 'asc')
      .executeTakeFirst()

    return row ?? null
  }

  async create(input: EvidenceReportCreateInput): Promise<EvidenceReportCreateResult> {
    const title = normalizeReportTitle(input.title)
    const inputMarkdown = normalizeGeneratedReportMarkdown(input.markdown)
    if (!inputMarkdown) {
      throw new Error('VALIDATION_ERROR: markdown is required for evidence report creation')
    }

    const formats = normalizeFormats(input.formats)
    const sources = dedupeSources(input.sources)
    const markdown = normalizeGeneratedReportMarkdown(
      markdownWithSourceUrls(inputMarkdown, sources)
    )
    const markdownChecksum = checksumForText(markdown)
    const ownerId = input.userId || input.agentId
    const actorContext: RequestActorContext = {
      traceId: randomUUID(),
      actorType: 'ai_employee',
      actorId: input.agentId,
      source: 'evidence_report_create',
      tenantId: input.tenantId,
    }

    let replacementNote: ExistingReportNote | null = null
    if (input.replaceNote) {
      const db = getDatabase()
      const current = await db.selectFrom('notes as n')
        .innerJoin('asset_versions as av', 'av.id', 'n.current_asset_version_id')
        .select(['n.id', 'n.owner_id', 'n.current_asset_id', 'n.current_asset_version_id', 'av.checksum'])
        .where('n.tenant_id', '=', input.tenantId).where('n.id', '=', input.replaceNote.id)
        .where('n.deleted_at', 'is', null).where('n.status', '!=', 'deleted')
        .where('av.deleted_at', 'is', null).executeTakeFirst()
      const previousChecksum = checksumForText(normalizeGeneratedReportMarkdown(
        markdownWithSourceUrls(normalizeGeneratedReportMarkdown(input.replaceNote.previousMarkdown), sources)
      ))
      if (!current || current.owner_id !== ownerId || !current.current_asset_version_id ||
          ![previousChecksum, markdownChecksum].includes(current.checksum)) {
        throw new Error('EVIDENCE_REPORT_REPLACEMENT_CHANGED')
      }
      if (current.checksum !== markdownChecksum) {
        await noteService.updateContent(input.tenantId, current.id, markdown, actorContext,
          { expectedCurrentAssetVersionId: current.current_asset_version_id })
      }
      replacementNote = await db.selectFrom('notes').select(['id', 'current_asset_id', 'current_asset_version_id'])
        .where('tenant_id', '=', input.tenantId).where('id', '=', current.id).executeTakeFirstOrThrow()
    }
    const existingNote = replacementNote ?? await this.findExistingReportNote({
      tenantId: input.tenantId,
      title,
      markdownChecksum,
    })
    const note = existingNote
      ? existingNote
      : await noteService.create(
          {
            tenantId: input.tenantId,
            ownerId,
            title,
            initialMarkdown: markdown,
            links: evidenceSourcesToNoteLinks(sources),
          },
          actorContext
        )
    const noteReused = Boolean(existingNote)

    const noteUrl = `/notes?note=${encodeURIComponent(note.id)}`
    const artifacts: EvidenceReportArtifact[] = [
      {
        type: 'note',
        title,
        url: noteUrl,
        created: !noteReused,
        reused: noteReused,
        note_id: note.id,
        asset_id: note.current_asset_id ?? undefined,
        asset_version_id: note.current_asset_version_id ?? undefined,
        mime: 'text/markdown',
      },
    ]

    let pdfAssetId: string | null = null
    let pdfAssetVersionId: string | null = null
    let pdfUrl: string | null = null
    let pdfReused = false
    if (formats.includes('pdf')) {
      const pdfFilename = safeFilename(title, 'pdf')
      const pdfSourceObjectId = `evidence_report:${input.tenantId}:${markdownChecksum}:pdf`
      const existingPdfBySource = await assetService.findGeneratedAssetBySource({
        tenant_id: input.tenantId,
        source: {
          source_provider: 'sara',
          source_object_id: pdfSourceObjectId,
        },
      })
      if (existingPdfBySource) {
        pdfAssetId = existingPdfBySource.asset_id
        pdfAssetVersionId = existingPdfBySource.asset_version_id
        pdfReused = true
      } else {
        const pdfBuffer = await renderPdfFromMarkdown({ title, markdown })
        const pdfChecksum = checksumForBuffer(pdfBuffer)
        const existingPdfByChecksum = await assetService.findGeneratedAssetByChecksum({
          tenant_id: input.tenantId,
          filename: pdfFilename,
          mime: 'application/pdf',
          checksum: pdfChecksum,
        })
        if (existingPdfByChecksum) {
          pdfAssetId = existingPdfByChecksum.asset_id
          pdfAssetVersionId = existingPdfByChecksum.asset_version_id
          pdfReused = true
        } else {
          const pdf = await assetService.createGeneratedAssetFromBuffer({
            tenant_id: input.tenantId,
            owner_id: ownerId,
            actor_id: input.agentId,
            actor_type: 'system',
            filename: pdfFilename,
            mime: 'application/pdf',
            bytes: pdfBuffer,
            title: `${title}.pdf`,
            description: 'Generated evidence report PDF',
            read_only: true,
            no_ai_usage: false,
            entity_links: [
              { entity_type: 'note', entity_id: note.id },
              ...evidenceSourcesToAssetLinks(sources),
            ],
            source: {
              source_provider: 'sara',
              source_object_id: pdfSourceObjectId,
              source_parent_type: 'note',
              source_parent_id: note.id,
            },
            audit_source: 'evidence_report_create',
          })
          pdfAssetId = pdf.asset_id
          pdfAssetVersionId = pdf.asset_version_id
        }
      }
      pdfUrl = pdfAssetId ? (evidenceAssetHref(pdfAssetId) ?? null) : null
      artifacts.push({
        type: 'pdf',
        title: `${title}.pdf`,
        url: pdfUrl ?? '',
        created: !pdfReused,
        reused: pdfReused,
        asset_id: pdfAssetId ?? undefined,
        asset_version_id: pdfAssetVersionId ?? undefined,
        mime: 'application/pdf',
      })
    }

    let taskResultId: string | null = null
    let taskResultContent: EvidenceReportCreateResult[typeof EVIDENCE_REPORT_TASK_RESULT_CONTENT]
    if (input.taskId) {
      const result = await taskService.createResult(
        {
          taskId: input.taskId,
          tenantId: input.tenantId,
          resultType: 'markdown',
          title,
          content: markdown,
          contentJson: {
            note_id: note.id,
            note_url: noteUrl,
            pdf_asset_id: pdfAssetId,
            pdf_url: pdfUrl,
            sources,
            artifacts,
          },
          metadataJson: {
            source: 'evidence_report_create',
            formats,
            source_count: sources.length,
            note_reused: noteReused,
            pdf_reused: pdfReused,
          },
          status: input.status ?? 'final',
          agentSessionId: input.agentSessionId ?? null,
          agentSessionRunId: input.agentSessionRunId ?? null,
          expectedTaskUpdatedAt: input.expectedTaskUpdatedAt ?? null,
        },
        actorContext
      )
      taskResultId = result.id
      taskResultContent = {
        title: result.title,
        content: result.content,
        content_json: result.content_json,
      }
    }

    const reportSources: EvidenceSource[] = [
      {
        title: `Report note: ${title}`,
        url: noteUrl,
        kind: 'report',
        entity_type: 'note',
        entity_id: note.id,
        evidence_ids: [],
        description: 'Generated Markdown evidence report.',
        purpose: 'result',
      },
      ...(pdfAssetId && pdfUrl
        ? [
            {
              title: `Report PDF: ${title}`,
              url: pdfUrl,
              kind: 'report' as const,
              entity_type: 'asset',
              entity_id: pdfAssetId,
              evidence_ids: [],
              description: 'Generated PDF evidence report.',
              purpose: 'result',
            },
          ]
        : []),
      ...sources,
    ]

    return {
      report: {
        title,
        note_id: note.id,
        note_url: noteUrl,
        pdf_asset_id: pdfAssetId,
        pdf_url: pdfUrl,
        task_result_id: taskResultId,
        formats,
        source_count: sources.length,
        note_reused: noteReused,
        pdf_reused: pdfReused,
      },
      artifacts,
      sources: reportSources,
      ...(taskResultContent ? { [EVIDENCE_REPORT_TASK_RESULT_CONTENT]: taskResultContent } : {}),
    }
  }
}

export const evidenceReportService = new EvidenceReportService()
