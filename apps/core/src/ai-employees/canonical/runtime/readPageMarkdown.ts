// One text for one page of a reader, whichever way it was called: directly, in a group or in a program.
import type { KnowledgeQuote } from './knowledgeQuotes'
import type { CitationHeading } from '../session/knowledgeCitations'
import { object } from '../sdk/returnedPages'
import { agendaMarkdown } from './agendaMarkdown'
import { changeOverviewMarkdown } from './changeOverviewMarkdown'
import { changesMarkdown } from './changesMarkdown'
import { chatMarkdown, containsTranscriptReceipt } from './chatEvidence'
import { directReadMarkdown } from './directReadMarkdown'
import { documentMarkdown, fileNote } from './documentMarkdown'
import { knowledgeMarkdown } from './knowledgePresentation'
import { lagebildMarkdown } from './lagebildMarkdown'
import { mailMarkdown, mailNote } from './mailMarkdown'
import { noteMarkdown, noteWords } from './noteMarkdown'
import { openAndNewMarkdown } from './openAndNewMarkdown'
import { personMarkdown } from './personMarkdown'
import { recordMarkdown } from './recordMarkdown'
import { statementMarkdown, statementNote } from './statementMarkdown'
import { taskNote } from './taskMarkdown'
import { workspaceNewsMarkdown } from './workspaceNewsMarkdown'

type Row = Record<string, unknown>

/** The view made for this shape. */
export function shapedMarkdown(page: Row, cite?: CitationHeading, quote?: KnowledgeQuote): string | undefined {
  return changeOverviewMarkdown(page, cite, quote) ?? directReadMarkdown(page) ?? agendaMarkdown(page, cite) ?? lagebildMarkdown(page, cite) ?? changesMarkdown(page, cite) ??
    chatMarkdown(page, false, cite) ?? knowledgeMarkdown(page, cite, quote)
}

// A page that none of the views can take apart, such as a fragment, still gets the words of its reader's view.
function words(page: Row): ((note: string) => string) | undefined {
  const meta = object(page.read_adapter_meta) ? page.read_adapter_meta : {}
  const area = String(meta.query_shape).split('.')[0]
  return area === 'email' ? mailNote(meta) : area === 'note' ? noteWords : area === 'task' ? note => taskNote(note) : area === 'knowledge' ? statementNote : area === 'document' ? note => fileNote(note).replace(/^(?:RELATED|COPIES)$/, '') : undefined
}

/** Every other page. `view` is the page after files are grouped and test entries are folded.
 * A conversation that failed its own checks is never shown through a general view. */
export function generalMarkdown(page: Row, view: Row, request: Row, cite?: CitationHeading): string | undefined {
  if (containsTranscriptReceipt(JSON.stringify(page))) return
  const continued = request.page === 'next'
  return mailMarkdown(page, cite, continued) ?? noteMarkdown(page, cite, continued) ?? documentMarkdown(page, view, cite) ?? statementMarkdown(view, cite) ?? openAndNewMarkdown(page, cite) ??
    personMarkdown(page, cite) ?? workspaceNewsMarkdown(page, cite) ??
    recordMarkdown(view, request, cite, words(page))
}
