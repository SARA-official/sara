import { workspaceReadDefaultCount } from '../../services/read-adapters/domains'

// A read whose meaning is clear although one of its fields is not the form the reader takes. The meaning is
// kept, the form is corrected and said. Who may read what is decided afterwards, on the corrected read.
type Read = Record<string, unknown>
export type ReadRepair = { kind: string; detail: string }

const text = (value: unknown): value is string => typeof value === 'string' && Boolean(value.trim())
const terms = (read: Read) => Array.isArray(read.topic_terms) && read.topic_terms.length > 0 && read.topic_terms.every(text)
const interpretive = new Set<unknown>(['research', 'explain', 'relationship'])
const recordsOnly = new Set<unknown>(['contact', 'company', 'initiative', 'activity'])
// A reference or a handle always has a digit or a sign that no name has.
const personName = /^\p{L}[\p{L}\p{M} .'’-]*$/u

export function unambiguousRead(read: Read): { read: Read; repairs: ReadRepair[] } {
  const repairs: ReadRepair[] = []
  const change = (kind: string, detail: string, fields: Read, without: readonly string[] = []) => {
    read = Object.fromEntries(Object.entries({ ...read, ...fields }).filter(([key]) => !without.includes(key)))
    repairs.push({ kind, detail: 'angepasst: ' + detail })
  }
  // The words of one term belong together, the terms are alternatives. A list inside the list says the same.
  if (Array.isArray(read.topic_terms) && read.topic_terms.some(Array.isArray) &&
      read.topic_terms.every(term => text(term) || Array.isArray(term) && term.length > 0 && term.every(text)))
    change('topic_terms_joined', 'Words given as a list inside topic_terms were read as one term, all of them must match.',
      { topic_terms: read.topic_terms.map(term => Array.isArray(term) ? term.join(' ') : term) })
  if (read.domain === 'email') {
    if ((read.read_mode === 'research' && (text(read.question) || terms(read) || read.participants) || read.read_mode === 'search' && text(read.question)) &&
        !read.record_ref && !read.record_refs && !read.thread_ref)
      change('email_search_mode', 'A search across mails is read_mode list with answer_contract research.',
        { read_mode: 'list', answer_contract: interpretive.has(read.answer_contract) ? read.answer_contract : 'research' })
    if (read.read_mode === 'detail' && read.answer_contract === 'list')
      change('email_detail_contract', 'Opened mails are read with answer_contract fact.', { answer_contract: 'fact' })
    if (read.read_mode === 'list' && interpretive.has(read.answer_contract) && Array.isArray(read.participants) && read.participants.length > 0 &&
        !text(read.question) && read.topic_terms === undefined && !read.thread_ref && !read.record_ref)
      change('email_person_list', 'Without words to search for, all mails of the named person are listed.', { answer_contract: 'list' })
  }
  // A further page states no question of its own: one made from the words would name another read than the first page.
  if (read.domain === 'chat' && read.read_mode === 'topic_search' && !text(read.question) && terms(read) && read.page !== 'next')
    change('chat_search_question', 'The words in topic_terms were also taken as the question.', { question: (read.topic_terms as string[]).join(', ') })
  // The marker names the historical reader, never an authorization. An ordinary
  // knowledge question without the marker still belongs to knowledge search.
  const before = 'chat_read_result:before'
  // An address or the marker of the compacted chat says which reader is meant, whatever domain stands beside it.
  const addressed = text(read.record_ref) && (read.record_ref === before || read.record_ref.startsWith(before + ':'))
  if ((addressed || read.label === before && !read.record_ref && text(read.question)) && read.domain !== 'knowledge') {
    const contract = ['fact', 'list', 'research', 'explain', 'relationship'].includes(String(read.answer_contract)) ? read.answer_contract : 'fact'
    const taken = ['read_mode', 'record_ref', 'question', 'count', 'page', 'status_message', 'label']
    change('compact_address_domain', 'The compacted chat is read with domain knowledge.',
      { domain: 'knowledge', answer_contract: contract },
      Object.keys(read).filter(key => !taken.includes(key) && key !== 'domain' && key !== 'answer_contract'))
  }
  if (read.domain === 'knowledge' && read.record_ref === before)
    change('compact_bare_address', 'The compacted chat was addressed without a place, it was searched or listed.',
      { record_ref: before + (text(read.question) ? ':search' : ':list') })
  if (read.domain === 'knowledge' && read.label === before && !read.record_ref && text(read.question))
    change('compact_question_search', 'Searched this compact for the supplied question, with no position selected.',
      { record_ref: before + ':search' }, ['label'])
  if (read.domain === 'knowledge' && text(read.record_ref) && read.record_ref.startsWith(before + ':')) {
    const place = read.record_ref.slice(before.length + 1)
    const search = place === 'search' || place.startsWith('search:')
    const mode = search ? 'search' : 'object'
    if (read.read_mode !== mode)
      change('question_search_read_mode', 'Used read_mode=' + mode + ' for the historical address.', { read_mode: mode })
    if (search && read.count === undefined) {
      const count = workspaceReadDefaultCount(String(read.answer_contract))
      change('compact_search_count', 'Used the workspace default of ' + count + ' full matches. Other parts remain listed.', { count })
    }
    if (read.answer_contract === 'list' && (place === 'first' || /^turn:\d+$/.test(place)))
      change('compact_turn_directory', 'Listed the requested historical positions. Open them with their part address.',
        { record_ref: before + ':list' + (place === 'first' ? '' : place.slice(4)) })
  }
  if (read.domain === 'knowledge' && typeof read.record_ref === 'string' && /^dev_(?:card|topic):./.test(read.record_ref) &&
      (read.read_mode === 'detail' || read.read_mode === 'object') && (read.read_mode === 'detail' || read.category === undefined || 'object_type' in read || 'name' in read))
    change('development_object', 'A development card or topic is read with read_mode object and category dev, without object_type or name.',
      { read_mode: 'object', category: 'dev' }, ['object_type', 'name'])
  if (read.domain === 'contact' && read.read_mode === 'detail' &&
      (text(read.record_ref) ? personName.test(read.record_ref.trim()) : read.record_ref === undefined && text(read.name)))
    change('contact_name', 'A name does not open a contact. The contacts with this name are listed, open one by its reference.',
      { read_mode: 'list', name: text(read.record_ref) ? read.record_ref : read.name }, ['record_ref'])
  if (recordsOnly.has(read.domain) && (interpretive.has(read.answer_contract) && !(read.domain === 'contact' && read.answer_contract === 'relationship') ||
      read.domain === 'activity' && read.answer_contract === 'aggregate'))
    change('records_contract', 'This domain returns stored records without interpreting or adding them up.', { answer_contract: read.read_mode === 'detail' ? 'fact' : 'list' })
  if (read.domain === 'document' && Array.isArray(read.selectors)) {
    const selectors = read.selectors.map((selector: unknown) => {
      if (text(selector)) return { selector_type: 'filename_or_title', text: selector }
      const { name, ...rest } = (selector && typeof selector === 'object' && !Array.isArray(selector) ? selector : {}) as Read
      return ['filename_or_title', 'text_contains'].includes(String(rest.selector_type)) && text(name) && rest.text === undefined ? { ...rest, text: name } : selector
    })
    if (selectors.some((selector, index) => selector !== (read.selectors as unknown[])[index]))
      change('document_selector_text', 'The words were taken as the text of the file selector.', { selectors })
  }
  return { read, repairs }
}
