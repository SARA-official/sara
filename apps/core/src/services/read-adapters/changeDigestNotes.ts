import type { TaskChangesNotListed } from './TaskReadAdapter'

export const changeClockNote = 'Each store keeps its own clock: knowledge records observed, valid-from and valid-until dates; tasks, notes and background texts record when they changed; thoughts record their last progress. A store without a validity interval shows none.'
export const developmentCandidateNote = 'Development candidate_count includes candidates before source checks. Its not_admitted_count is cumulative across completed development source pages.'
export const excludedEntriesNote = 'Ledger, regression, disturbance and attempt entries are kept out of product/knowledge changes and counted under digest.noise by label and kind, before source checks; they remain fully readable through the returned raw changes selector (read_mode=changes with the same date_range, stores and count).'
export const missingSourceNote = 'Every entry whose source link is missing states source.status=missing with reason_code SOURCE_LINK_MISSING; its read selector still opens the exact record.'
export const digestCountsNote = 'Digest counts cover the rows examined for this page; the returned continuation_token reaches the next curated page and the raw changes selector reaches every candidate in the window.'
/** The list reads these areas for nobody. Unsaid, a complete list looks like everything that is new. */
export const outsideChangesNote = 'Not part of this list: mail, appointments, files, chats, contacts and companies. Read them with their own domain before saying what is new there, or that nothing is.'

/** What changed among the tasks and is not in the list, in numbers and with the way to it. */
export function taskChangeNotes(tasks: { reason?: string; notListed?: TaskChangesNotListed } | undefined): string[] {
  if (!tasks || tasks.reason) return []
  if (!tasks.notListed) return ['Task changes exclude development commitments. Read them with domain=task, read_mode=recent_activity and task_filters.category=dev.']
  const { proposals, new_proposals: fresh, development_commitments: development } = tasks.notListed
  return [
    ...(proposals ? [`${proposals} ${proposals === 1 ? 'proposal' : 'proposals'} in the inbox of a project changed in this time, too, ${fresh} of them new. Nobody has accepted them yet, so they are counted here and not listed. Read them with read_mode changes, stores ["tasks"] and the same date_range.`] : []),
    ...(development ? [`${development} development ${development === 1 ? 'commitment' : 'commitments'} changed in this time, too, and ${development === 1 ? 'is' : 'are'} not listed. Read them with domain task, read_mode recent_activity and task_filters {"category":"dev"}.`] : []),
  ]
}
