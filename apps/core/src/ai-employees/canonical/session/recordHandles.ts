import { chatQueryField } from '../../../services/read-adapters/chatReadForms'
import { fieldNamesOtherKind, ownRecordField, typedReference } from '../../../ai-runtime/tools/referenceKinds'

// The model names a record by the number of its heading or by a short word such as "Board 1".
// A handle selects a value this turn already printed. It grants nothing: the reader or the
// action checks actor, access and version of the restored reference as before.
type Slot = (key: string, ref: string) => string
const slot = /(?:^|_)(?:refs?|ids?)$/
// These fields never hold a number of their own, so "56" can only mean the heading [56].
const numberedField = /^(?:record|person|project|initiative|company|hat|folder|thread)_refs?$|^(?:board_id|unit_id|source_account_ids)$/
const filterField = /^(?:board|person|project|company|hat|folder|thread)$/
// Operations of our own records. A connected system has numbers of its own: its contact 56 is not the heading [56].
const ownOperation = /^(?:task|crm_contact|company|note|initiative|board|knowledge|email|mail|asset|document|calendar|person|team|artifact|presentation|audio|evidence|data\.change$)/

// A reference field takes the typed form, an ID field only the identity in it. A record type without
// a board is the exception: board_id tells it from a board by its type. A person in task_id keeps its type too,
// so the refusal can say that the field wants a task. The list of projects prints initiatives.
const fit: Slot = (key, ref) => {
  // An artifact and its revision are addressed without a kind everywhere.
  const own = /^(?:artifact|revision):(.+)$/.exec(ref)?.[1]
  if (own) return own
  const [, kind, identity] = typedReference.exec(ref) ?? []
  if (!identity || !/ids?$/.test(key) || kind === 'record_type' && key === 'board_id') return ref
  return fieldNamesOtherKind(key, kind!) && !(kind === 'initiative' && /project_ids?$/.test(key)) ? ref : identity
}

/** A contact goes by two names: reads say person, writes say contact. It is one record and carries one sign. */
export const otherContactRef = (ref: string) => ref.startsWith('person:') ? 'contact:' + ref.slice(7) : ref.startsWith('contact:') ? 'person:' + ref.slice(8) : ref

export function createRecordHandles(
  numbered: (position: number) => string | undefined,
  current?: (ref: string) => boolean,
) {
  const refs = new Map<string, string>()
  const labels = new Map<string, string>()
  const counts = new Map<string, number>()

  /** A word and a number for a record without a heading number. The same record keeps its handle. */
  function label(ref: string, visible = true): string {
    const known = labels.get(ref) ?? labels.get(otherContactRef(ref))
    if (known) {
      if (visible && !refs.has(known)) refs.set(known, ref)
      return known
    }
    const kind = /^([a-z][a-z_]*):/i.exec(ref)?.[1] ?? 'record'
    const word = kind[0]!.toUpperCase() + kind.slice(1).replaceAll('_', ' ')
    const count = (counts.get(word) ?? 0) + 1
    const issued = word + ' ' + count
    counts.set(word, count)
    labels.set(ref, issued)
    if (visible) refs.set(issued, ref)
    return issued
  }

  const restore = (key: string, value: string, own: boolean) => {
    if (key === 'calendar_ref' || key === 'event_ref') {
      // Only a heading or a word label actually issued by this record map can
      // resolve a calendar selector. A bare ordinal is never a list index.
      const heading = /^\[([1-9]\d*)\]$/.exec(value.trim())
      const bound = heading ? numbered(Number(heading[1])) : refs.get(value.trim())
      const prefix = key === 'calendar_ref' ? 'calendar:' : 'calendar_event:'
      return bound?.startsWith(prefix) && current?.(bound) ? bound : value
    }
    const position = /^\[?([1-9]\d*)\]?$/.exec(value.trim())
    // A bare digit can be a real identifier in any other field.
    const ref = position && (value.includes('[') || numberedField.test(key) || own && ownRecordField(key)) ? numbered(Number(position[1])) : refs.get(value.trim().replaceAll('_', ' '))
    // The reference of a stored entry already names the ID that unit_id asks for.
    return ref !== undefined ? fit(key, ref) : key === 'unit_id' && value.startsWith('atomic_unit:') ? fit(key, value) : value
  }

  /** Whole reference fields only. Text, questions and unknown handles pass unchanged to the validators. */
  function resolve<T>(value: T, key = '', own = false): T {
    if (typeof value === 'number' && own && ownRecordField(key)) return restore(key, String(value), own) as T
    if (typeof value === 'string') return (slot.test(key) ? restore(key, value, own) : value) as T
    if (Array.isArray(value)) return value.map(item => resolve(item, key, own)) as T
    if (value && typeof value === 'object' && 'operation' in value && 'arguments' in value) {
      const args = resolve(value.arguments, value.operation === 'data.query' ? 'data.query' : '', ownOperation.test(String(value.operation)))
      // The sources of a thought are references. In a reply the same word carries what it cites.
      return { ...value, arguments: value.operation === 'my_topics' && args && typeof args === 'object' && 'sources' in args
        ? { ...args, sources: resolve(args.sources, 'record_refs') } : args } as T
    }
    // Both execute and the SDK pass a query through here. Only a chat reference can select a heading.
    if (value && typeof value === 'object' && 'entity' in value && value.entity === 'chat' &&
        (key === 'data.query' || 'operation' in value && value.operation === 'data.query') && 'filter' in value && Array.isArray(value.filter)) {
      return { ...value, filter: value.filter.map(condition =>
        condition && typeof condition.field === 'string' && chatQueryField(condition.field) === 'thread_ref'
          ? { ...condition, value: resolve(condition.value, 'record_ref') } : condition) } as T
    }
    // A data.query filter names its field beside the value: { field: 'board', op: 'eq', value: '[56]' }.
    if (value && typeof value === 'object' && 'field' in value && 'value' in value && filterField.test(String(value.field)))
      return { ...value, value: resolve(value.value, value.field === 'board' ? 'board_id' : value.field + '_ref', own) } as T
    // data.change names the record it changes in reference. Elsewhere that word also carries titles.
    if (value && typeof value === 'object' && 'reference' in value && 'entity' in value && 'fields' in value) {
      const { reference, ...rest } = value
      return { ...resolve(rest, '', own), reference: resolve(reference, 'record_ref') } as T
    }
    // A task number may be a citation or the suffix of a displayed task label.
    // Only task detail reads may use the latter shorthand, never a change.
    if (value && typeof value === 'object' && 'domain' in value && value.domain === 'task' &&
        'read_mode' in value && value.read_mode === 'detail' && 'record_ref' in value) {
      const match = /^(?:\[([1-9]\d*)\]|([1-9]\d*))$/.exec(String(value.record_ref).trim())
      if (match) {
        const n = match[1] ?? match[2]!
        const shown = new Set([numbered(Number(n)), refs.get('Task ' + n)].filter(ref => ref?.startsWith('task:')))
        const { record_ref, ...rest } = value
        return { ...resolve(rest, '', own), record_ref: shown.size === 1 ? [...shown][0] : record_ref } as T
      }
    }
    // Two fields of our own say in another way which record they take.
    const names = (name: string) => key === 'field_choices' ? 'contact_id' : name === 'sourceMailId' ? 'source_mail_id' : name
    if (value && typeof value === 'object')
      return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, resolve(item, names(name), own)])) as T
    return value
  }
  /** A fixed plain sign that is valid from the start of the turn, without a read that printed it. */
  const name = (sign: string, ref: string) => void refs.set(sign, ref)
  function withdraw(ref: string) {
    const sign = labels.get(ref) ?? labels.get(otherContactRef(ref))
    if (sign) refs.delete(sign)
  }
  return { label, name, resolve, withdraw, records: () => [...labels.keys()] }
}
export type RecordHandles = ReturnType<typeof createRecordHandles>
