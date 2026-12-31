import type {
  WorkCounts, WorkMilestone, WorkNeedsYouItem, WorkOrderBasis, WorkOrderDetail, WorkOrderRow, WorkOrderState, WorkOverview, WorkProject, WorkRuleMatch,
  WorkRunningItem, WorkTopicDetail, WorkTopicNode,
} from '@sara/contracts'

import type { OrderComment, OrderResult } from './orderTalk'
import { STATES, basis, checks, indent, join, section, stand, time } from './workDoorText'

/**
 * What SARA reads about the project management: German Markdown, as short as it can be without
 * leaving something out. Orders are named by their number, Themen and Meilensteine by their name.
 */
const day = (at: string) => new Intl.DateTimeFormat('de-AT', { timeZone: 'Europe/Vienna', day: '2-digit', month: '2-digit', year: 'numeric' }).format(new Date(at))

const COUNTS: Array<[keyof WorkCounts, string]> = [['inbox', 'im Eingang'], ['open', 'offen'], ['inProgress', 'in Arbeit'], ['waiting', 'wartet'],
  ['inReview', 'in Abnahme'], ['accepted', 'wartet auf Freigabe'], ['closed', 'beendet']]
export const counts = (of: WorkCounts) => COUNTS.flatMap(([key, name]) => (of[key] ? [`${of[key]} ${name}`] : [])).join(', ') || 'keine Aufträge'

export function orderLine(order: WorkOrderRow, withTopic = true): string {
  return `- ${order.number} ${order.title}: ${STATES[order.state]}${order.held ? ' (angehalten)' : ''}${order.incident ? ', dringend' : ''}`
    + `${order.assignee ? `, ${order.assignee.name}` : ''}${withTopic && order.topic ? `, Thema ${order.topic.name}` : ''}`
    + `${order.checks.total ? `, Prüfungen ${order.checks.met}/${order.checks.total}` : ''}`
    + `${order.state === 'waiting' ? `, wartet auf ${order.waitingFor?.name ?? indent(order.waitingOn ?? 'eine Antwort')}` : ''}`
    + `${order.blockedBy.length ? `, erst nach ${order.blockedBy.map((other) => other.number).join(', ')}` : ''}`
    + `${order.successor ? `, weiter in ${order.successor.number}` : ''}`
}

const NEEDS: Record<WorkNeedsYouItem['reason'], string> = {
  accept: 'bereit zur Abnahme durch ihn', approve: 'abgenommen, wartet auf seine Freigabe', waiting: 'wartet auf ihn', question: 'offene Frage eines Mitarbeiters',
  predecessor: 'ein Vorgänger endete ohne Abnahme', release: 'darf erst beginnen, wenn er es freigibt', command: 'ein Befehl an eine Session schlug fehl oder ist unklar',
  session: 'eine Session wartet auf ihn', inbox: 'Vorschläge im Eingang',
}
const KINDS: Partial<Record<WorkNeedsYouItem['kind'], string>> = { milestone: 'Meilenstein ', topic: 'Thema ' }
export function needsYou(project: WorkProject, items: WorkNeedsYouItem[]): string {
  const whose = project.mine ? '' : `${project.name} gehört ${project.owner.name}; gezeigt ist nur, was auf den Nutzer dieses Chats wartet.\n`
  return `${whose}${items.length ? needLines(items) : 'Nichts wartet auf ihn.'}`
}
const needLines = (items: WorkNeedsYouItem[]) => items.map((item) => `- ${item.kind === 'project' ? `${item.count} Aufträge`
  : `${item.number ? `${item.number} ` : KINDS[item.kind] ?? ''}${item.title}`}: ${NEEDS[item.reason]}`
  + `${item.kind !== 'project' && item.count && item.count > 1 ? ` (${item.count})` : ''}${item.since ? `, seit ${time(item.since)}` : ''}`).join('\n')

const RUNS: Record<WorkRunningItem['state'], string> = { waiting_for_person: 'wartet auf eine Person', running: 'arbeitet', unreachable: 'nicht erreichbar', unknown: 'Zustand unbekannt', idle: 'ruht', ended: 'beendet' }
export function running({ running: items, runningKnown, runningHidden }: Pick<WorkOverview, 'running' | 'runningKnown' | 'runningHidden'>): string {
  const lines = items.map((item) => `- ${item.employee.name}: ${RUNS[item.state]}${item.order ? ` an ${item.order.number} ${item.order.title}` : ''}`
    + `${item.topic ? `, Thema ${item.topic.name}` : ''}${item.activity ? `, ${indent(item.activity)}` : ''}, zuletzt gesehen ${time(item.observedAt)}`)
  return join([
    lines.join('\n') || (runningKnown ? 'Gerade arbeitet niemand.' : 'Die Programme der Mitarbeiter haben sich noch nie gemeldet; ob jemand arbeitet, ist nicht bekannt.'),
    runningHidden ? `${runningHidden} weitere Sessions werden nur gezählt, nicht gezeigt.` : null,
  ], '\n')
}

function tree(topics: WorkTopicNode[]): string {
  return topics.filter((node) => node.isMainPlace && !node.archived).map((node) => `${'  '.repeat(node.level - 1)}- ${node.name}`
    + `${node.state === 'broken' ? ' (kaputt)' : ''}${node.released ? ' (freigegeben)' : ''}: ${counts(node.totals)}`
    + `${node.responsible ? `, verantwortlich ${node.responsible.name}` : ''}`).join('\n')
}

export function overview(data: WorkOverview): string {
  const { project, topics, withoutTopic } = data
  const archived = topics.filter((node) => node.isMainPlace && node.archived).length
  return join([
    `# ${project.name} (${project.prefix}), Eigentümer ${project.owner.name}`,
    section(`Wartet auf ${project.owner.name}`, needsYou(project, data.needsYou)),
    section('Läuft gerade', running(data)),
    section('Themen (Zahlen mit allem darunter)', join([
      tree(topics) || 'Noch keine.', counts(withoutTopic) === 'keine Aufträge' ? null : `Ohne Thema: ${counts(withoutTopic)}`,
      archived ? `${archived} archivierte Themen sind nicht gezeigt.` : null,
    ], '\n')),
  ])
}

const milestoneLine = (item: WorkMilestone) => `- ${item.title}: Ziel ${item.target ?? 'nicht festgelegt'}, jetzt ${item.current ?? 'nicht gemessen'}`
  + `${item.currentAt ? ` (${day(item.currentAt)}${item.currentBy ? `, ${item.currentBy.name}` : ''})` : ''}`
  + `${item.status === 'done' ? ', abgeschlossen' : item.released ? ', freigegeben' : ', nicht freigegeben'}${item.status === 'blocked' ? ', blockiert' : ''}`
  + `${item.dueDate ? `, fällig ${item.dueDate}` : ''}; ${counts(item.counts)}`

export function topic(data: WorkTopicDetail, address: string): string {
  const { topic: head, orders } = data
  const waiting = orders.filter((order) => ['waiting', 'in_review', 'in_acceptance', 'accepted'].includes(order.state))
  const rest = orders.filter((order) => !waiting.includes(order))
  return join([
    `# Thema ${head.name}`,
    join([
      `${head.released ? 'Freigegeben' : 'Nicht freigegeben: einzelne Aufträge darin beginnen erst nach der Freigabe'}${head.state === 'broken' ? ', kaputt' : ''}${head.archived ? ', archiviert' : ''}.`
        + ` Verantwortlich: ${head.responsible?.name ?? 'niemand'}. Nimmt ab: ${head.acceptor?.name ?? 'der Eigentümer'}.`,
      data.places.length ? `Liegt unter: ${data.places.map((place) => place.path.join(' > ')).join('; ')}` : 'Liegt ganz oben.',
      head.goal ? `Ziel: ${indent(head.goal)}` : null, head.description && head.description !== head.goal ? indent(head.description) : null,
      `Eigene Aufträge: ${counts(head.counts)}. Mit allem darunter: ${counts(head.totals)}.`, `Adresse: ${address}`,
    ], '\n'),
    basis({ basis: { rules: data.rules, decisions: [], stand: null, links: [] }, withheld: false }).filter(Boolean).join('\n\n') || null,
    stand(head.name, data.stand),
    section('Meilensteine', data.milestones.map(milestoneLine).join('\n')),
    section('Themen darunter', data.children.map((child) => `- ${child.name}: ${counts(child.totals)}`).join('\n')),
    section('Wartet auf jemanden', waiting.map((order) => orderLine(order, false)).join('\n')),
    section('Weitere Aufträge direkt hier', rest.map((order) => orderLine(order, false)).join('\n')),
    section('Verknüpft', data.links.map((link) => `- ${link.object.title ?? link.object.type} (${link.type})`).join('\n')),
  ])
}

/** What a search in another place says when its words name an order: where that is read. One sentence, no ids. */
export const namedOrder = (order: { number: string; title: string | null; state: WorkOrderState | null }): string => (
  order.state === null ? `Einen Auftrag ${order.number} gibt es nicht.`
    : order.title === null ? `${order.number} ist ein Auftrag (${STATES[order.state]}) und für KI gesperrt, nur Menschen lesen ihn.`
      : `${order.number} ist der Auftrag „${order.title}“ (${STATES[order.state]}); lies ihn mit project_work_read, view=order, order=${order.number}.`)

export function order(data: {
  detail: WorkOrderDetail; comments: OrderComment[]; results: OrderResult[]; basis: WorkOrderBasis; milestone: WorkMilestone | null; owner: string; address: string
}): string {
  const { detail, comments, results } = data
  const { order: head, links } = detail
  const linked = (kind: string, direction: string) => links.filter((link) => link.kind === kind && link.direction === direction)
    .map((link) => `- ${link.order.number} ${link.order.title} (${STATES[link.order.state]})${link.afterRelease ? ', erst nach der Freigabe' : ''}`).join('\n')
  const said = (comment: OrderComment) => `- ${comment.author}${comment.kind === 'question' ? ' fragt' : ''} (${time(comment.at)}): ${indent(comment.body)}`
  return join([
    `# ${head.number}: ${head.title}`,
    join([
      `Zustand: ${STATES[head.state]}${head.run > 1 ? `, ${head.run}. Lauf` : ''}${head.incident ? ', dringend' : ''}${head.held ? ', angehalten: beginnt erst, wenn der Eigentümer ihn weiterlaufen lässt' : ''}`
        + `${head.state === 'waiting' ? `, wartet auf ${head.waitingFor ? `${head.waitingFor.name}: ` : ''}${indent(head.waitingOn ?? 'eine Antwort')}` : ''}.`,
      `Zugewiesen: ${head.assignee?.name ?? 'niemandem'}. Abnahme: ${head.acceptor?.name ?? data.owner}. Angelegt von ${head.createdBy?.name ?? 'unbekannt'} am ${day(head.createdAt)}.`,
      `Thema: ${head.topic?.name ?? 'keines'}${data.milestone ? `. Meilenstein: ${data.milestone.title}, Ziel ${data.milestone.target ?? 'nicht festgelegt'}, jetzt ${data.milestone.current ?? 'nicht gemessen'}` : ''}.`,
      head.blockedBy.length ? `Beginnt erst nach ${head.blockedBy.map((other) => other.number).join(', ')}.` : null,
      head.closedAt ? `Beendet am ${day(head.closedAt)}${head.closedReason ? `: ${indent(head.closedReason)}` : ''}.` : null, `Adresse: ${data.address}`,
    ], '\n'),
    section('Warum', head.why ?? 'Nicht ausgearbeitet.'), section('Was', head.what ?? 'Nicht ausgearbeitet.'), section('Wie', head.how ?? 'Nicht ausgearbeitet.'),
    checks(detail.checks),
    section('Herkunft', join([
      head.origin.note, head.origin.chat ? `Aus einem Chat${head.origin.chat.words ? `, bestellt mit: ${indent(head.origin.chat.words)}` : ', von SARA vorgeschlagen'}` : null,
      head.origin.cards.length ? `Alte Karten: ${head.origin.cards.map((card) => [card.id, card.title].filter(Boolean).join(' ')).join('; ')}` : null,
    ], '\n')),
    head.answer ? section('Letzte Antwort des Eigentümers', `${head.answer.text} (${time(head.answer.at)})`) : null,
    section('Vorgänger (muss vorher fertig sein)', linked('after', 'out')), section('Danach kommt', linked('after', 'in')),
    section('Folgeauftrag von', linked('follow_up_of', 'out')), section('Folgeaufträge', linked('follow_up_of', 'in')),
    section('Ersetzt durch', linked('replaced_by', 'out')), section('Ersetzt', linked('replaced_by', 'in')),
    section('Läufe (neuester zuerst)', detail.runs.map((run) => `- ${run.number}. Lauf: gebaut von ${run.builtBy?.name ?? 'unbekannt'}`
      + `${run.handedOverAt ? `, übergeben ${time(run.handedOverAt)}` : ''}${run.verdict ? `; ${VERDICTS[run.verdict.result]} von ${run.verdict.by?.name ?? 'unbekannt'} ${time(run.verdict.at)}`
        + `${run.verdict.reason ? `: ${indent(run.verdict.reason)}` : ''}` : ''}${run.release ? `; ${VERDICTS[run.release.result]} ${time(run.release.at)}${run.release.reason ? `: ${indent(run.release.reason)}` : ''}` : ''}`).join('\n')),
    ...results.map((result, index) => section(`${index ? 'Früheres Ergebnis' : 'Ergebnis'} (${result.author}, ${time(result.at)})`, result.content)),
    section('Fragen, Antworten und Kommentare', comments.map(said).join('\n')),
    ...basis({ basis: data.basis, withheld: false }),
  ])
}
const VERDICTS = { accepted: 'abgenommen', released: 'freigegeben', returned: 'zurückgegeben', faulty: 'fehlerhaft', reopened: 'wieder geöffnet' } as const

export const rules = (items: WorkRuleMatch[], more: boolean) => join([
  items.map((rule) => `- ${rule.id} (${rule.kind === 'decision' ? 'Entscheidung' : 'Regel'}, ${day(rule.at)}): ${indent(rule.text)}`).join('\n')
    || 'SARA kennt keine passende Regel oder Entscheidung.',
  more ? 'Es gibt mehr Treffer, als hier stehen. Frag mit mehr Wörtern.' : null,
])

/** One page of a long text, cut between lines; what is left is said. */
const PAGE = 36_000
export function page(text: string, number: number): { text: string; pages: number } {
  if (text.length <= PAGE) return { text, pages: 1 }
  const pages: string[] = []
  let rest = text
  while (rest.length > PAGE) {
    const cut = rest.lastIndexOf('\n', PAGE)
    const end = cut > 0 ? cut : PAGE
    pages.push(rest.slice(0, end))
    rest = rest.slice(end).replace(/^\n/u, '')
  }
  if (rest) pages.push(rest)
  const wanted = Math.min(Math.max(number, 1), pages.length)
  return { text: pages[wanted - 1]!, pages: pages.length }
}
