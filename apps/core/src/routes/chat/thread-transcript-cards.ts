/**
 * What a reply shows besides its text (files, captures, drafts, artefacts, research), as one line
 * each for the chat export: what the card is and its title. A title the reader has no access to
 * stays out; the line itself stays, so the export never drops a card without saying so.
 */
import type { UiLocale } from '@sara/contracts'
import type { FastifyRequest } from 'fastify'
import { ArtifactError } from '../../artifacts/types'
import { CanonicalArtifactService } from '../../artifacts/service'
import { getDatabase } from '../../config/database'
import type { ChatMessageWithAttachments } from '../../services/ChatService'
import { evidenceResearchRunAccessGranted } from '../evidence-research'

const CARD_WORDS = {
  de: { file: 'Datei', screenshot: 'Bildschirmfoto', pdf: 'PDF', mailDraft: 'E-Mail-Entwurf', result: 'Ergebnis',
    research: 'Recherche', artifact: 'Artefakt', cancelled: 'abgebrochen', presentation: 'Präsentation',
    document: 'Dokument', chart: 'Diagramm', diagram: 'Schaubild', page: 'Seite' },
  en: { file: 'File', screenshot: 'Screenshot', pdf: 'PDF', mailDraft: 'Mail draft', result: 'Result',
    research: 'Research', artifact: 'Artifact', cancelled: 'cancelled', presentation: 'Presentation',
    document: 'Document', chart: 'Chart', diagram: 'Diagram', page: 'Page' },
} as const

/** Rows that are a card as a whole: their catalogue text is interface copy, the card is content. */
export const CARD_ROW_TYPES: ReadonlySet<string> = new Set(['artifact_revision', 'evidence_research_handoff'])

const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
const text = (value: unknown) => typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : ''
const line = (kind: string, title: string) => title ? `${kind}: ${title}` : kind

function jsonArray(value: unknown): unknown[] {
  if (typeof value !== 'string') return Array.isArray(value) ? value : []
  try { const parsed: unknown = JSON.parse(value); return Array.isArray(parsed) ? parsed : [] } catch { return [] }
}

async function artifactLine(tenantId: string, userId: string, params: Record<string, unknown>, locale: UiLocale) {
  const words = CARD_WORDS[locale]
  const saved = text(params.presentation_title)
  if (params.artifact_state === 'cancelled') return line(`${words.artifact} (${words.cancelled})`, saved)
  const ref = text(params.artifact_ref) || text(params.artifact_revision_ref)
  if (!ref) return line(words.artifact, saved)
  try {
    // The card's own read: artifacts are owner-private, also inside a shared chat.
    const view = await new CanonicalArtifactService().resolve(ref, { tenant_id: tenantId, owner_user_id: userId },
      text(params.artifact_revision_ref) || undefined)
    const kind = words[view.artifact_type as keyof typeof words] ?? words.artifact
    // Each presentation revision keeps its own name; the shared instance title may differ.
    const own = view.artifact_type === 'presentation'
      ? text(object(object(view.current_revision.source_json).spec).title) : ''
    return line(kind, own || text(view.title) || saved)
  } catch (error) {
    if (error instanceof ArtifactError && error.code === 'REFERENCE_NOT_ACCESSIBLE') return line(words.artifact, saved)
    throw error
  }
}

async function researchLine(request: FastifyRequest, tenantId: string, runId: string, locale: UiLocale) {
  const run = runId ? await getDatabase().selectFrom('evidence_research_run').select(['user_id', 'question'])
    .where('tenant_id', '=', tenantId).where('id', '=', runId).executeTakeFirst() : undefined
  return line(CARD_WORDS[locale].research,
    run && evidenceResearchRunAccessGranted(request, run.user_id) ? text(run.question) : '')
}

/** The card lines of one message, in the order the conversation shows them. */
export async function readCardLines(
  request: FastifyRequest, tenantId: string, userId: string, message: ChatMessageWithAttachments, locale: UiLocale,
): Promise<string[]> {
  const words = CARD_WORDS[locale]
  const params = object(message.message_params)
  if (message.semantic_type === 'artifact_revision') return [await artifactLine(tenantId, userId, params, locale)]
  if (message.semantic_type === 'evidence_research_handoff') {
    return [await researchLine(request, tenantId, text(params.runId), locale)]
  }
  return [
    ...message.attachments.filter(attachment => attachment.type === 'asset')
      .map(attachment => line(words.file, text(attachment.filename))),
    ...(message.web_captures ?? []).map(capture => line(capture.kind === 'pdf' ? words.pdf : words.screenshot,
      text(capture.title) || text(capture.final_url) || text(capture.requested_url))),
    ...(message.role === 'assistant' ? jsonArray(params.mail_compose) : [])
      .map(preview => line(words.mailDraft, text(object(preview).subject))),
    ...jsonArray(message.sources).map(object).filter(source => source.purpose === 'result')
      .map(source => line(words.result, text(source.title))),
  ]
}
