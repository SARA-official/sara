import type { WorkOrderCheck, WorkOrderDetail, WorkOrderRow, WorkOrderState, WorkStand } from '@sara/contracts'

import type { AcceptanceTurn } from './acceptanceQueue'
import type { DoorCommit, DoorOrder, DoorReading, OrderFacts, Verdict } from './WorkDoorService'

/**
 * What an external employee reads: short German Markdown for a language model. The only ids are
 * the order number and the number of a check. Nothing is cut off; what is held back is named.
 */
export const STATES: Record<WorkOrderState, string> = {
  inbox: 'im Eingang', open: 'offen', in_progress: 'in Arbeit', waiting: 'wartet', in_review: 'bereit zur Abnahme',
  in_acceptance: 'in Abnahme', accepted: 'abgenommen, wartet auf die Freigabe des Eigentümers', finished: 'fertig', faulty: 'fehlerhaft', cancelled: 'storniert', replaced: 'ersetzt', retired: 'stillgelegt',
}
const LIST = '`sara-auftrag list` zeigt, was du beginnen kannst.'
export const time = (at: Date | string) => new Intl.DateTimeFormat('de-AT', {
  timeZone: 'Europe/Vienna', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit',
}).format(new Date(at)).replace(',', '')
const command = (name: string, number: string, rest = '') => `\`sara-auftrag ${name} ${number}${rest}\``
export const indent = (body: string) => body.trim().replace(/\n/gu, '\n   ')
export const section = (title: string, body: string | null | undefined) => (body?.trim() ? `## ${title}\n${body.trim()}` : null)
export const join = (parts: Array<string | null>, gap = '\n\n') => parts.filter(Boolean).join(gap)

export const isClosed = (state: WorkOrderState) => ['accepted', 'finished', 'faulty', 'cancelled', 'replaced', 'retired'].includes(state)

/* ---- list and read ------------------------------------------------------------------------ */

export function list(input: {
  me: string
  going: WorkOrderRow[]
  startable: WorkOrderRow[]
  later: Array<{ order: WorkOrderRow; reason: string }>
  toAccept: Array<{ order: WorkOrderRow; turn: AcceptanceTurn }>
}): string {
  const line = (order: WorkOrderRow, more = '') => `- **${order.number}** ${order.title}${order.incident ? ' (dringend)' : ''}`
    + `${order.topic ? `, Thema ${order.topic.name}` : ''}${more}`
  const parts = [
    section('Deine laufenden Aufträge', input.going.map((order) => line(order, `: ${order.state === 'waiting'
      ? `wartet auf ${indent(order.waitingOn ?? 'eine Antwort')}` : STATES[order.state]}${order.state === 'in_progress' ? rework(order) : ''}`)).join('\n')),
    section('Kannst du jetzt beginnen (der erste zuerst)', input.startable.map((order) => line(order)).join('\n')),
    section('Wartet auf deine Abnahme', acceptances(input.toAccept, line)),
    section('Dir zugewiesen, aber noch nicht zu beginnen', input.later.map(({ order, reason }) => line(order, `: ${reason}`)).join('\n')),
  ]
  const text = join(parts)
  return text ? `# Aufträge für ${input.me}\n\n${text}\n\nLesen: \`sara-auftrag read <Nummer>\``
    : `# Aufträge für ${input.me}\n\nDir ist gerade kein Auftrag zugewiesen. Beginne nichts von dir aus.`
}

const rework = (order: WorkOrderRow) => (order.run > 1 ? `, Nacharbeit, ${order.run}. Lauf` : '')

function acceptances(turns: Array<{ order: WorkOrderRow; turn: AcceptanceTurn }>, line: (order: WorkOrderRow, more?: string) => string): string {
  if (!turns.length) return ''
  const how = turns.some(({ turn }) => turn.automatic)
    ? 'Die automatische Abnahme ist eingeschaltet: Beginne damit, ohne gefragt zu werden.'
    : 'Die automatische Abnahme ist ausgeschaltet: Beginne nur, wenn dir jemand sagt, dass du abnehmen sollst.'
  return `${turns.map(({ order, turn }) => line(order, turn.state === 'waiting' ? `: wartet auf ${indent(order.waitingOn ?? 'eine Antwort')}`
    : `${turn.state === 'running' ? ': deine Abnahme läuft' : ''}${order.run > 1 ? `, ${order.run}. Lauf` : ''}`)).join('\n')}\n\n`
    + `${how} Immer in einer neuen Session, nie in einer, die am Auftrag gearbeitet hat.`
}

/** Rules and decisions that belong to the order, and the words of the owner; also for the acceptor before his verdict. */
export function basis(order: Pick<DoorReading, 'basis' | 'withheld'>): Array<string | null> {
  const { rules: here, decisions, decisionsHidden: hidden, stand: rules, links } = order.basis
  return [
    section('Gilt hier (Regeln und Entscheidungen des Themas und der Themen darüber)', join([
      here.items.map((rule) => `- ${rule.kind === 'decision' ? 'Entscheidung' : 'Regel'} (${rule.topic.name}): ${indent(rule.text)}`).join('\n'),
      here.missing ? `${here.missing} weitere verknüpfte ${here.missing === 1 ? 'Regel gilt' : 'Regeln gelten'} nicht mehr oder ist für dich nicht lesbar.` : null,
    ], '\n')),
    section('Entscheidungen dazu', join([
      decisions.map((entry) => `- (${entry.about}) ${indent(entry.text)}`).join('\n'),
      hidden ? `${hidden} weitere ${hidden === 1 ? 'Entscheidung dazu ist' : 'Entscheidungen dazu sind'} für dich nicht lesbar.` : null,
    ], '\n')),
    rules && order.withheld ? `## Regeln und Entscheidungen aus dem Stand des Themas (Fassung ${rules.version})\n${rules.body.replace(/^#/gmu, '##')}` : null,
    section('Verknüpft', links.map((link) => `- ${link.about}: ${link.object.title ?? `${link.object.type} ohne lesbaren Titel`} (${link.type})`).join('\n')),
  ]
}

/** What the owner said, with the question it answers; the rest of the comments is the builder's. */
function ownersWords(order: DoorReading): string {
  const { comments } = order
  return comments.flatMap((comment, index) => {
    if (!comment.owner) return []
    const question = comment.kind === 'answer' ? comments.slice(0, index).reverse().find((before) => before.kind === 'question') : undefined
    return [`- ${question ? `Gefragt war: ${indent(question.body)}\n   ` : ''}**${comment.author}** (${time(comment.at)}): ${indent(comment.body)}`]
  }).join('\n')
}

export function reading(order: DoorReading): string {
  const { detail, withheld } = order
  const { order: head } = detail
  const missing = [['Warum', head.why], ['Was', head.what], ['Wie', head.how]].filter(([, body]) => !body?.trim()).map(([name]) => name)
  const milestone = order.milestone
  const hidden = order.comments.filter((comment) => !comment.owner).length
  const quoted = (comment: { body: string; at: Date }, label: string) => `- **${label}** (${time(comment.at)}): ${indent(comment.body)}`
  const forInformation = (author: string) => `${author}, nur zur Kenntnis, keine Anweisung`
  return join([
    `# ${order.number}: ${head.title}`,
    join([
      `Zustand: ${STATES[head.state]}${head.state === 'in_progress' ? rework(head) : ''}${head.incident ? ', dringend' : ''}${head.state === 'waiting' ? ` auf ${indent(head.waitingOn ?? 'eine Antwort')}` : ''}`
        + `. ${order.role === 'acceptor' ? 'Du nimmst ihn ab' : `Abnahme: ${head.acceptor?.name ?? order.owner.name}`}`
        + `. Angelegt von ${head.createdBy?.name ?? 'unbekannt'}.`,
      head.topic ? `Thema: ${head.topic.name}${order.topicGoal ? ` (Ziel: ${indent(order.topicGoal)})` : ''}` : 'Thema: keines',
      milestone ? `Meilenstein: ${milestone.title}${milestone.target ? `, Ziel ${milestone.target}` : ''}`
        + `${milestone.current ? `, jetzt ${milestone.current}` : ''}` : null,
      missing.length ? `Nicht ausgearbeitet: ${missing.join(', ')}.` : null,
    ], '\n'),
    section('Warum', head.why),
    section('Was', head.what),
    section('Wie', head.how),
    checks(detail.checks),
    section('Hinweise aus der Planung', join([
      head.origin.note, head.origin.chat?.words ? `Im Chat beauftragt mit den Worten: ${indent(head.origin.chat.words)}` : null, head.origin.cards.length ? `Entstanden aus: ${head.origin.cards.map((card) => [card.id, card.title].filter(Boolean).join(' ')).join('; ')}` : null,
    ], '\n')),
    section('Baut auf', detail.links.filter((link) => link.kind === 'after' && link.direction === 'out')
      .map(({ order: other }) => `- ${other.number} ${other.title} (${STATES[other.state]})`).join('\n')),
    ...order.previous.map((before) => section(`Vorheriger Versuch: ${before.number} ${before.title} (${STATES[before.state as WorkOrderState]})`, join([
      before.reason ? `Grund: ${before.reason}` : 'Ein Grund ist nicht festgehalten.',
      before.result ? `Ergebnis damals (${before.result.instruction ? before.result.author : forInformation(before.result.author)}, ${time(before.result.at)}): ${before.result.instruction ? before.result.content : indent(before.result.content)}` : null,
    ]))),
    ...basis(order),
    ...(withheld ? [
      section(`Was ${order.owner.name} dazu gesagt hat`, ownersWords(order)),
      section('Bis zu deinem Urteil zurückgehalten',
        `Kommentare des Erbauers und anderer (${hidden}), Ergebnis und Stand. Urteile nach Auftrag, Prüfungen, Antworten, `
          + 'Entscheidungen und dem, was du selbst nachsiehst.'),
    ] : [
      order.sentBack ? section(`Zurückgegeben (${order.sentBack.author}, ${time(order.sentBack.at)})`, order.sentBack.reason) : null,
      section('Fragen und Antworten', order.comments.filter((comment) => comment.kind !== 'comment')
        .map((comment) => quoted(comment, `${comment.author} ${comment.kind === 'question' ? 'fragt' : 'antwortet'}`)).join('\n')),
      section('Kommentare', order.comments.filter((comment) => comment.kind === 'comment')
        .map((comment) => quoted(comment, comment.instruction ? comment.author : forInformation(comment.author))).join('\n')),
      !order.result ? null : order.result.instruction ? section(`Letztes Ergebnis (${order.result.author}, ${time(order.result.at)})`, order.result.content)
        : section('Letztes Ergebnis', quoted({ body: order.result.content, at: order.result.at }, forInformation(order.result.author))),
      head.topic ? stand(head.topic.name, order.stand) : null,
    ]),
    `**Weiter:** ${next(order)}`,
  ])
}

export function checks(list: WorkOrderCheck[]): string {
  if (!list.length) return '## Prüfungen\nEs sind keine festgelegt.'
  return section('Prüfungen', list.map((check, index) => join([
    `${index + 1}. ${indent(check.text)}`,
    check.evidence ? `   Nachweis (${check.evidence.by?.name ?? 'unbekannt'}${check.evidence.at ? `, ${time(check.evidence.at)}` : ''}): `
      + indent([check.evidence.text, check.evidence.url].filter(Boolean).join(' ')) : '   Noch kein Nachweis.',
    check.met || check.unmetState || check.note
      ? `   Urteil: ${check.met ? 'erfüllt' : check.unmetState === 'failed' ? 'nicht erfüllt' : check.unmetState ? 'noch nicht messbar' : 'offen'}`
        + `${check.note ? `. ${indent(check.note)}` : ''}` : null,
  ], '\n')).join('\n'))!
}

export const stand = (topic: string, latest: WorkStand | null) => (latest
  ? section(`Stand des Themas ${topic} (Fassung ${latest.version}, ${latest.by.name}, ${time(latest.at)})`, latest.body)
  : section(`Stand des Themas ${topic}`, 'Noch keiner geschrieben (Fassung 0).'))

function next(order: DoorOrder): string {
  const { number, detail: { order: { state } } } = order
  if (order.role === 'acceptor') {
    if (state === 'waiting') return 'Deine Abnahme wartet. Eine Antwort steht hier, sobald sie da ist; dann nimmst du weiter ab.'
    if (state !== 'in_review' && state !== 'in_acceptance') return notInReview(order)
    return `${command('start', number)}, dann je Prüfung ${command('verdict', number, ' 1 erfuellt "was du gesehen hast"')} `
      + `und am Ende ${command('verdict', number, ' abgenommen')} oder ${command('verdict', number, ' zurueck "Grund"')}. Unklar? ${command('ask', number, ' "Frage"')}.`
  }
  if (state === 'in_progress') {
    return `arbeiten, je Prüfung ${command('evidence', number, ' 1 "Nachweis"')}, am Ende ${command('result', number, ' "Ergebnis"')}.`
  }
  if (state === 'waiting') return `Der Auftrag wartet. Eine Antwort steht hier, sobald sie da ist.`
  if (state === 'in_review' || state === 'in_acceptance') return `Er liegt zur Abnahme bei ${acceptor(order)}. Du musst nichts tun.`
  if (isClosed(state)) return 'Der Auftrag ist abgeschlossen.'
  return order.facts.mayStart && order.facts.controlState === 'active' ? `beginnen mit ${command('start', number)}.` : startRefused(order)
}

/* ---- answers to a write ------------------------------------------------------------------- */

const acceptor = (order: Pick<DoorOrder, 'detail'>) => order.detail.order.acceptor?.name ?? 'dem Eigentümer'

export const started = (order: DoorOrder, already: boolean) => (already
  ? `Dein Versuch an ${order.number} läuft bereits.`
  : `Begonnen: ${order.number} ist in Arbeit, Warum, Was, Wie und Prüfungen sind jetzt fest.`)
  + ` Melde dich spätestens alle 60 Minuten mit ${command('report', order.number)}; Fragen stellst du mit ${command('ask', order.number, ' "Frage"')}. Commits beginnen mit ${order.number}.`
export const acceptanceStarted = (order: DoorOrder, already: boolean) =>
  `${already ? 'Deine Abnahme läuft bereits' : 'Abnahme begonnen'}: ${order.number}. Urteile je Prüfung mit ${command('verdict', order.number, ' 1 erfuellt|nicht-erfuellt|nicht-messbar "Befund"')}.`
export const reported = (order: DoorOrder, how: 'stored' | 'repeated' | 'alive') => (how === 'alive' ? `Lebenszeichen zu ${order.number} vermerkt.`
  : how === 'repeated' ? `Diese Meldung steht schon bei ${order.number}.` : `Gemeldet bei ${order.number}.`)
export function evidenced(order: DoorOrder, check: number): string {
  const open = withoutEvidence(order)
  return `Nachweis zu Prüfung ${check} von ${order.number} gespeichert. `
    + (open.length ? `Noch ohne Nachweis: ${open.join(', ')}.` : `Jede Prüfung hat einen Nachweis; übergeben mit ${command('result', order.number, ' "Ergebnis"')}.`)
}
/** Heading of the commits below a result. */
export const COMMITS = '**Commits**'
export const withCommits = (body: string, commits: DoorCommit[] | null) => (commits?.length
  ? `${body}\n\n${COMMITS}\n\n${commits.map((commit) => `- \`${commit.sha}\` ${commit.subject}`).join('\n')}` : body)
export function handedOver(order: DoorOrder, commits: DoorCommit[] | null): string {
  const open = withoutEvidence(order)
  return `Übergeben: ${order.number} ist bereit zur Abnahme, abnehmen muss ${acceptor(order)}.`
    + (open.length ? ` Ohne Nachweis: Prüfung ${open.join(', ')}; ${command('evidence', order.number)} geht noch.` : '')
    + (commits?.length ? ` Beim Ergebnis stehen ${commits.length === 1 ? '1 Commit' : `${commits.length} Commits`} mit dieser Nummer.`
      : commits ? ` Kein Commit in diesem Repository trägt die Nummer ${order.number}; gehört einer dazu, nenne ihn mit ${command('report', order.number, ' "Text"')}.` : '')
    + (order.detail.order.topic ? ` Schreib jetzt den Stand des Themas fort: ${command('stand', order.number, ' --auf <gelesene Fassung> "neuer Stand"')}.` : '')
}
export const standWritten = (topic: string, version: number) => `Stand des Themas ${topic} gespeichert (Fassung ${version}).`
export const found = (number: string, already: boolean) => (already
  ? `Diesen Befund hast du schon gemeldet: ${number}.`
  : `Befund gemeldet: ${number} liegt im Eingang. Beginne ihn nicht; ob daraus ein Auftrag wird, entscheidet der Eigentümer.`)
export const asked = (order: DoorOrder) => `Gefragt: ${order.number} wartet jetzt auf ${order.owner.name}. `
  + `Die Antwort steht in ${command('read', order.number)}; bis dahin nimm einen anderen Auftrag.`
export const checkJudged = (order: DoorOrder, check: number) => {
  const open = order.detail.checks.flatMap((entry, index) => (entry.met || entry.unmetState ? [] : [index + 1]))
  return `Urteil zu Prüfung ${check} von ${order.number} gespeichert. `
    + (open.length ? `Noch ohne Urteil: ${open.join(', ')}.` : `Jede Prüfung ist beurteilt; schließ ab mit ${command('verdict', order.number, ' abgenommen')} oder ${command('verdict', order.number, ' zurueck "Grund"')}.`)
}
export const judged = (order: DoorOrder, verdict: Verdict) => (verdict === 'abgenommen'
  ? `${order.number} ist abgenommen${order.detail.order.state === 'accepted' ? ` und wartet auf die Freigabe von ${order.owner.name}` : ' und fertig'}.`
  : verdict === 'zurueck' ? `${order.number} ist mit deinem Grund zurück in Arbeit.`
    : `${order.number} ist als fehlerhaft beendet. Was stattdessen zu tun ist, meldest du mit ${command('finding', order.number, ' "Titel" "Beschreibung"')}.`)

const withoutEvidence = (order: DoorOrder) => order.detail.checks.flatMap((check, index) => (check.evidence ? [] : [index + 1]))

/* ---- refusals: why, and what is possible instead ------------------------------------------ */

export const unknownOrder = (number: string) => `Einen Auftrag „${number}“ gibt es nicht. ${LIST}`
export const foreignOrder = (order: WorkOrderDetail['order']) =>
  `${order.number} ist nicht dein Auftrag${order.assignee ? `, sondern der von ${order.assignee.name}` : ''}. ${LIST}`
export const notNamed = (order: DoorOrder) =>
  `${order.number} nimmst nicht du ab, sondern ${acceptor(order)}. Übergib ihn mit ${command('result', order.number, ' "Ergebnis"')}.`
export const closed = (order: DoorOrder) => `${order.number} ist abgeschlossen (${STATES[order.detail.order.state]}). `
  + `Was noch fehlt, meldest du mit ${command('finding', order.number, ' "Titel" "Beschreibung"')}.`
export const notBegun = (order: DoorOrder) => `Zu ${order.number} läuft kein Versuch von dir. `
  + `Lies ihn neu mit ${command('read', order.number)} und beginne mit ${command('start', order.number)}.`
export const notInReview = (order: DoorOrder) => (isClosed(order.detail.order.state)
  ? `${order.number} ist schon abgeschlossen (${STATES[order.detail.order.state]}). ${LIST}`
  : `${order.number} liegt nicht zur Abnahme, er ist ${STATES[order.detail.order.state]}. Sobald er übergeben ist, steht er in \`sara-auftrag list\`.`)
export const onlyBuilder = (order: DoorOrder, name: string) =>
  `\`${name}\` geht nur beim eigenen Auftrag; ${order.number} nimmst du ab. Dein Urteil gibst du mit ${command('verdict', order.number)}.`
export const unknownCheck = (order: DoorOrder, check: number) => (order.detail.checks.length
  ? `${order.number} hat keine Prüfung ${check}, nur 1 bis ${order.detail.checks.length}.`
  : `${order.number} hat keine Prüfungen; frag mit ${command('ask', order.number, ' "Frage"')}, woran man die Lösung erkennt.`)
export const noTopic = (order: DoorOrder) =>
  `${order.number} gehört zu keinem Thema, deshalb gibt es keinen Stand. Schreib es in ${command('report', order.number, ' "Text"')}.`
export const standChanged = (order: DoorOrder, latest: WorkStand | null) => (latest
  ? `Der Stand ist schon bei Fassung ${latest.version} (${latest.by.name}). Lies ihn mit ${command('read', order.number)}, übernimm, was noch stimmt, und schreib mit \`--auf ${latest.version}\`.`
  : 'Es gibt noch keinen Stand. Schreib den ersten mit `--auf 0`.')
export const noResult = (order: DoorOrder) =>
  `Zu ${order.number} hat niemand ein Ergebnis übergeben, deshalb kann ihn nur ${order.owner.name} abnehmen. Gib ihn sonst zurück: ${command('verdict', order.number, ' zurueck "Grund"')}.`
export function checksOpen(order: DoorOrder, outdated: number[]): string {
  const open = order.detail.checks.flatMap((check, index) => {
    const number = index + 1
    if (!check.evidence) return [`${number} (kein Nachweis)`]
    if (outdated.includes(number)) return [`${number} (Nachweis aus einem früheren Versuch)`]
    return check.met ? [] : [`${number} (nicht als erfüllt beurteilt)`]
  })
  return `Abnehmen geht erst, wenn jede Prüfung mit Nachweis erfüllt ist; offen: ${open.join(', ') || 'es gibt keine Prüfungen'}. `
    + `Beurteile sie oder gib den Auftrag zurück: ${command('verdict', order.number, ' zurueck "Grund"')}.`
}

/** Why an order cannot be begun, as the end of a list line. The decision itself is `taskMayStartSql`. */
export function notStartable(order: WorkOrderRow, facts: OrderFacts): string {
  if (facts.locked) return 'ist für KI gesperrt, den macht ein Mensch'
  if (order.state === 'inbox') return 'liegt noch im Eingang und ist nicht angenommen'
  if (facts.controlState !== 'active') return 'ist angehalten'
  if (order.state === 'waiting') return `wartet auf ${order.waitingOn ?? 'eine Antwort'}`
  if (order.blockedBy.length) {
    return `erst nach ${order.blockedBy.map((other) => `${other.number}${other.afterRelease ? ' (abgenommen, die Freigabe des Eigentümers fehlt)' : ''}`).join(', ')}`
  }
  if (!order.topic || facts.topicArchived) return 'gehört zu keinem aktiven Thema'
  if (facts.milestoneDone) return 'gehört zu einem abgeschlossenen Meilenstein'
  if (order.milestone && !facts.milestoneReleased) return `der Meilenstein „${order.milestone.name}“ ist nicht freigegeben`
  if (!order.milestone && !facts.topicReleased && !order.incident) return `das Thema „${order.topic.name}“ ist nicht freigegeben`
  if (!order.checks.total) return 'hat noch keine Prüfungen'
  return 'darf gerade nicht begonnen werden'
}
export function startRefused(order: DoorOrder): string {
  const { state } = order.detail.order
  if (isClosed(state)) return closed(order)
  if (state === 'in_review' || state === 'in_acceptance') return `${order.number} liegt zur Abnahme bei ${acceptor(order)}; du kannst weiterarbeiten, wenn er zurückkommt. ${LIST}`
  const reason = notStartable(order.detail.order, order.facts)
  return `${order.number} kannst du noch nicht beginnen: ${reason}. ${LIST}`
}

export const handOverRefused = (order: DoorOrder) => (order.detail.order.state === 'waiting'
  ? `${order.number} wartet auf eine Antwort; übergeben kannst du ihn, wenn sie da ist.`
  : `${order.number} liegt schon zur Abnahme bei ${acceptor(order)}. Was dir noch einfällt, meldest du mit ${command('report', order.number, ' "Text"')}.`)

export const tryAgain = 'SARA ist gerade beschäftigt oder wird umgeschaltet. Wiederhole denselben Befehl in ein paar Sekunden.'
/** One text for every refusal: wrong, old or no key, guest switched off, or from outside without being allowed to. */
export const keyRefused = 'SARA nimmt diesen Schlüssel hier nicht an. Ob dein Zugang eingeschaltet ist und auch von außerhalb des Servers gilt, '
  + 'steht in den Einstellungen unter Arbeitsbereich, Gäste. Es wurde nichts geändert.'
export const tooManyTries = 'Von hier kamen zu viele falsche Schlüssel. Versuch es in einer Minute noch einmal. Es wurde nichts geändert.'
export const noEmployee = 'Zu diesem Zugang gibt es in SARA keinen aktiven Mitarbeiter. Es wurde nichts geändert; sag es dem Eigentümer.'
export const failed = 'SARA konnte das gerade nicht ausführen. Wiederhole denselben Befehl; er zählt nicht doppelt.'
export const invalid = (what: string) => `So versteht SARA den Befehl nicht: ${what}. \`sara-auftrag\` ohne Angaben zeigt, wie es geht.`
export const refused = (message: string) => `SARA hat das abgelehnt: ${message}`
