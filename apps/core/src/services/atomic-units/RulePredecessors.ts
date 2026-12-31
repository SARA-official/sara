import { getAiEmployeeChatRuntimeLimits } from '../../config/chatRuntimeLimits'
import { redactSensitiveText } from '../logging/SensitiveLogRedaction'
import { contentTokens } from './KnowledgeReplacementCue'

interface RuleHead {
  unitId: string
  scopeId: string
  renderedSentence: string
  row: { key: string; event: string; text: string; truncated: boolean }
}

export type RuleDiscovery = (input: { statement: string; titles: string[] }) => Promise<unknown>

// A title is an index into the already authorized originals. It never replaces an original
// in the relation judgment. Never expose the ledger envelope, source key or event handle.
export function ruleWording(text: string, scope: string) {
  const role = scope.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return redactSensitiveText(text)
    .replace(new RegExp('(?:^|\\s)' + role + '/[\\w.-]+', 'gu'), ' ')
    .replace(/\b(?:evt_[0-9a-f]{20,}|[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}|[0-9a-f]{12,})\b/gi, '')
    .replace(/(?:\/(?:root|tmp)\/\S+|\b(?:alle|planner|lane:[\w.-]+)\/[\w.-]+)/gu, ' ')
    .replace(/\s+/gu, ' ').trim()
}

// An audience (e.g. everyone) does not identify a service. Check the
// affected clauses, never a shared name only found in a retained clause.
function namedComponents(sentence: string) {
  const text = sentence.normalize('NFC').replace(/https?:\/\/\S+|\/(?:root|tmp)\/\S+/gu, ' ')
  // Recognise dotted, snake_case and compound command names, without
  // treating a hyphenated adjective, a URL or a file path as an identity.
  const tokens = text.match(/[\p{L}\p{N}_]+(?:[.-][\p{L}\p{N}_]+)*/gu) ?? []
  return new Set(tokens.filter(token => /^[a-z][a-z0-9]*(?:[-._][a-z0-9]+)+$/u.test(token) &&
    (/[._]/u.test(token) || token.startsWith('sara-') || /-.+-/u.test(token))))
}

export function identifiesRuleTargets(incoming: string, replaced: readonly string[]) {
  const named = namedComponents(incoming)
  return replaced.every(clause => {
    const targets = namedComponents(clause)
    return [...targets].every(name => named.has(name))
  })
}

function title(head: RuleHead) {
  const match = /^note \S+ \S+ (?:von|by) \S+\s+(?:pin:\s*)?([^\n]+)/u.exec(head.row.text)
  const heading = ruleWording(match?.[1] ?? '', head.scopeId)
    .replace(/^[^\s]+ \d{1,2}\.\d{1,2}\.\d{4} [^,]*?Vienna, (?:wörtlich|verbatim):\s*/iu, '')
  return heading && !/^(?:rule|regel|note|pin|none|\.{3})[:.\s]*$/iu.test(heading) && !/(?:…|\.{3})$/u.test(heading)
    ? heading : ruleWording(head.renderedSentence, head.scopeId)
}

function family(head: RuleHead) {
  return head.row.key.slice(head.scopeId.length + 1).replace(/[-_.]20\d{6}$/u, '').toLowerCase()
}

function anchors(head: RuleHead) {
  const label = contentTokens(family(head).replace(/^(?:owner|planner|lane)[-_.]/u, ''))
  return [...label].filter(word => /\p{L}/u.test(word))
}

// The 426-title directory was ~61 KiB and timed out as one request. Split
// by the actual numbered UTF-8 text. An oversized title travels intact.
function directoryGroups(titles: string[]) {
  const groups: { offset: number; titles: string[] }[] = []
  let bytes = 0
  for (const [offset, title] of titles.entries()) {
    const size = Buffer.byteLength(title)
    let group = groups.at(-1)
    if (!group || bytes + size + ('\n' + (group.titles.length + 1) + '. ').length > 8 * 1024) {
      group = { offset, titles: [] }
      groups.push(group)
      bytes = 0
    }
    bytes += size + ((group.titles.length ? '\n' : '') + (group.titles.length + 1) + '. ').length
    group.titles.push(title)
  }
  return groups
}

async function nominations(statement: string, titles: string[], discover: RuleDiscovery) {
  const groups = directoryGroups(titles)
  const positions: number[][] = []
  let next = 0, failed = false
  async function examine(titles: string[], offset: number): Promise<number[]> {
    const result = await discover({ statement, titles })
    const count = titles.length
    if (!result || typeof result !== 'object' || !('considered' in result) ||
        typeof result.considered !== 'number' || !Number.isSafeInteger(result.considered) ||
        result.considered < 1 || result.considered > count || !('review' in result) ||
        !Array.isArray(result.review) || new Set(result.review).size !== result.review.length ||
        !result.review.every(position => Number.isSafeInteger(position) && position > 0 && position <= count))
      throw new Error('RULE_DISCOVERY_INCOMPLETE')
    if (result.considered === count) return result.review.map(position => offset + position - 1)

    // A reply covering 54 out of 55 does not identify which title was skipped.
    // Discard those positions and re-examine only this group. Stay in the same
    // worker slot, strictly reduce the group and never replay a transport failure.
    if (count === 1 || failed) throw new Error('RULE_DISCOVERY_INCOMPLETE')
    const middle = Math.floor(count / 2)
    const left = await examine(titles.slice(0, middle), offset)
    if (failed) throw new Error('RULE_DISCOVERY_INCOMPLETE')
    const right = await examine(titles.slice(middle), offset + middle)
    return left.concat(right)
  }
  async function screen() {
    while (!failed && next < groups.length) {
      const index = next++
      const group = groups[index]!
      try {
        positions[index] = await examine(group.titles, group.offset)
      } catch (error) {
        failed = true
        throw error
      }
    }
  }
  // Match ProviderClientDispatcher foreground capacity. Stop taking new
  // groups on failure and drain all dispatched calls before returning.
  const width = Math.min(groups.length, getAiEmployeeChatRuntimeLimits().workerConcurrency + 2)
  const results = await Promise.allSettled(Array.from({ length: width }, screen))
  for (const result of results) if (result.status === 'rejected') throw result.reason
  return positions.flat()
}

/** Neither a shared role nor one ordinary word is a pair judgment.
 * A model nomination can add a paraphrase, never drop a direct match. */
export async function selectRulePredecessors<T extends RuleHead>(input: {
  current: T; admitted: readonly T[]; vectors: ReadonlyMap<string, number>; discover: RuleDiscovery
}) {
  const { current, admitted, vectors } = input
  const selected: T[] = [], unresolved: T[] = [], screen: T[] = [], titles: string[] = []
  const statement = ruleWording(current.renderedSentence, current.scopeId)
  if (current.row.truncated || !statement) return { selected, unresolved: [current], screened: 0, direct: 0 }
  const normalized = current.renderedSentence.trim().normalize('NFC')
  const property = anchors(current)
  const words = contentTokens(current.renderedSentence)
  const references = new Set((current.renderedSentence.match(/[\p{L}\p{N}_.:-]+\/[\p{L}\p{N}_.-]+|evt_[0-9a-f]{20,}/gu) ?? [])
    .map(reference => reference.replace(/\.+$/u, '')))
  for (const other of admitted) {
    if (other.unitId === current.unitId || other.scopeId !== current.scopeId) continue
    const heading = title(other)
    if (other.row.truncated || !heading || !other.renderedSentence.trim()) {
      unresolved.push(other)
      continue
    }
    const semantic = vectors.get(other.unitId)
    const previous = anchors(other)
    const priorWords = contentTokens(other.renderedSentence)
    // An entire multi-word key alias must also appear in both actual statements.
    const shared = (terms: string[]) => terms.length > 1 && terms.every(word => words.has(word) && priorWords.has(word))
    if (family(current) === family(other) || references.has(other.row.key) || references.has(other.row.event) ||
        normalized === other.renderedSentence.trim().normalize('NFC') ||
        (semantic !== undefined && Number.isFinite(semantic)) ||
        shared(property) || shared(previous)) {
      selected.push(other)
    } else {
      screen.push(other)
      titles.push(heading)
    }
  }
  const direct = selected.length
  for (const index of await nominations(statement, titles, input.discover)) selected.push(screen[index]!)
  return { selected, unresolved, screened: screen.length, direct }
}
