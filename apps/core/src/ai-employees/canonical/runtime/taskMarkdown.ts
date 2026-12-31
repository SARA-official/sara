// What a task reader says about its page, in the words a chat needs. How to choose a read stands once in
// the tool description. Here stays only what this page covers.
import { assistantReadDisplayLabels } from '../../../coreengine/presenter/sanitizeAssistantOutput'

// Rules for choosing and presenting a read, and mechanics that the entries or the first line show themselves.
const REPEATED = ['This ONE page is complete for', 'TASK-only answer source', 'Scope: all visible workspace tasks', 'For open/urgent/important task questions',
  'For open/urgent work use TASK open_enumeration', 'TASK answer order', 'Exact task totals in this scope', 'The explicit topic query matches', 'Task dates alone never establish',
  'For German prose use each record', 'Ordered by urgency', 'Association ref/name pairs', 'Soft-deleted tasks', 'Every text of this task is returned whole', 'Further tasks ', 'Testdaten on this returned page',
  'This is a continued page:']
const REWORDED: [RegExp, string][] = [
  // No entry says that its description exists. A shortened text names the characters that are missing.
  [/^Task records are returned at preview level: .* was not returned at all\..*$/s, 'Descriptions are not shown here. To read one, open its task with read_mode detail.'],
  [/^Development commitments are separate\..*$/s, 'Development commitments are not among them.'],
  [/^This result has an explicit assignee restriction.*$/s, 'Only tasks assigned to this person. Unassigned work is not among them.'],
  [/^This result is priority-filtered\..*$/s, 'Only tasks of the requested priorities. The counts cover only them.'],
  [/^(\d+) test tasks were excluded from this scope.*$/s, '$1 test tasks are left out. A search with task_filters.query finds them.'],
  [/^(\d+) proposal\(s\) waiting in the inbox.*$/s, '$1 proposals in project inboxes are not counted, nobody has accepted them yet. A search with task_filters.query finds them.'],
  [/^Tasks without a due date are outside this scan by definition: (\d+) task\(s\).*$/s, '$1 tasks without a due date also match and are not shown. open_enumeration reads them.'],
  [/^Ordered by when the task row last changed\..*$/s, 'Latest change first. What was changed, and by whom, is not recorded here.'],
  [/^This detail read returns the task record only\..*$/s, 'Subtasks, comments and result texts are only counted here, under omitted.'],
]
const none = /^(?:0 test tasks|0 proposal|Tasks without a due date are outside this scan by definition: 0 task)/

/** The states a page was read for, in the words its entries use. */
export function taskStates(notes: readonly unknown[]): string {
  const read = notes.map(note => typeof note === 'string' && /^This read covered tasks in status ([^;]+);/.exec(note)?.[1]).find(Boolean)
  return read ? 'states read: ' + read.split(', ').map(status => assistantReadDisplayLabels(status)?.de.status ?? status).join(', ') : ''
}

/** `listed` when the first line of the page already names the states. */
export const taskNote = (note: string, listed = false): string => {
  if (none.test(note) || REPEATED.some(start => note.startsWith(start))) return ''
  const states = taskStates([note])
  if (states) return listed ? '' : 'Tasks, ' + states + '. Any other state is outside this read.'
  return REWORDED.reduce((text, [shape, words]) => text.replace(shape, words), note)
}
