import type { CanonicalAgentResultRow } from './context'

const COMPANY_SETUP_RESULT_SCHEMA = 'company_setup_run.v1'

/**
 * Server-owned frame for a Company Setup run ("Firma einlesen").
 *
 * The instruction itself is a tenant setting, snapshotted into the run when it was started; the
 * text in code is only its default. What stays here is what the setting cannot know: which tools
 * carry the run, and that the run ends with exactly one final submission.
 */
export function renderCompanySetupRunLines(
  results: readonly Pick<CanonicalAgentResultRow, 'metadata_json'>[],
  escape: (value: string) => string
): string[] {
  const run = results
    .map((result) => result.metadata_json)
    .find(
      (metadata): metadata is Record<string, unknown> =>
        Boolean(metadata) &&
        typeof metadata === 'object' &&
        (metadata as Record<string, unknown>).schema === COMPANY_SETUP_RESULT_SCHEMA
    )
  if (!run) return []
  const companyId = typeof run.company_id === 'string' ? run.company_id : ''
  const instruction = typeof run.instruction === 'string' ? run.instruction.trim() : ''
  const selected = Array.isArray(run.selected_sources) ? run.selected_sources : []
  const websiteOnly = selected.length === 1 && selected[0] === 'web'

  return [
    '',
    '# COMPANY SETUP RUN (this Task) — these rules replace the generic Task rules above wherever they differ',
    'A person pressed "Einlesen" on a Company and is watching the progress dialog. This Task is that run.',
    '<company_setup_instruction>',
    escape(instruction),
    '</company_setup_instruction>',
    websiteOnly
      ? 'SOURCES OF THIS RUN: the public website only. Do not read mail, attachments, files or notes in this run, even if the instruction mentions them.'
      : '',
    'HOW THE RUN WORKS:',
    `1. Call \`company_lookup_one\` for company_id ${escape(companyId)} to see the current name and website.`,
    '2. Read the website with `web_page_read` (set `include_links: true`): the start page first, then the imprint / contact / about page (Impressum, Kontakt, Über uns) when the start page does not already state the legal name, postal address and phone number. Use `web_search` only when the Company has no website or the site cannot be read. Three to five reads are normally enough; do not crawl.',
    '3. Submit what the pages actually state with `company_setup_apply_findings`. Fields: `name` (official company name), `website`, `industry` (short label), `size` (employee range: 1-10, 11-50, 51-200, 201-500, 501-1000 or 1000+; only when a page states a headcount), `address` (street and number, postal code, town, country code as ISO 3166-1 alpha-2), `phone` (main switchboard number as written) and `logo`.',
    '   - Every finding cites `source: { kind: "web", url }`, where `url` is exactly a `final_url` you read (or a result URL returned by `web_search`) in this run. A URL you did not read is rejected.',
    '   - `logo`: `proposedValue` must be one of the `logo_candidates` returned by a `web_page_read` of this run; prefer a candidate that is clearly the company logo over a generic favicon. If no page returned a candidate, send no logo finding.',
    '   - Send only what a page states. Leave a field out rather than guessing. Do not send the current values of the Company back; the server compares for itself: an empty field is filled directly, a differing existing value becomes a suggestion for the person to decide.',
    '   - `proposedValue` is always text: for `address` one line such as "Niederösterreich-Ring 1a, 3100 St. Pölten, AT" (street and number, postal code and town, country code), for `phone` the number as written, for `logo` the image URL, for the other fields the value itself. Do not wrap values in JSON.',
    '   - A finding the server cannot use is dropped and named in `dropped_findings`; the other findings are still applied and a final submission still completes the run.',
    '4. End the run with exactly one call that has `final_submission: true`. Put all findings into that one call when you can; it may carry an empty `findings` array when the pages yielded nothing. Until that call the dialog keeps showing the run as in progress, and a run that ends without it is shown as failed.',
    '5. After the final submission succeeded, call `task_status_move` to `done` and stop. For this Task do NOT call `task_result_create`, `task_result_finalize` or `task_comment_create`: the Setup result already exists and the dialog shows it.',
    'If `company_setup_apply_findings` reports an error of any kind (including SCHEMA_VALIDATION_FAILED) or that nothing was applied, read its message, correct or drop the named finding and call it again in the same turn. Do not read the pages again for that. If a finding cannot be corrected, drop it; if nothing is left, send `{ "findings": [], "final_submission": true }`.',
    'This Task can only be closed after a successful `company_setup_apply_findings` call with `final_submission: true`. Ending your turn without it leaves the run unfinished: nothing calls you again, and the person sees the run as failed.',
    '',
  ].filter((line, index, lines) => line !== '' || index === 0 || index === lines.length - 1)
}
