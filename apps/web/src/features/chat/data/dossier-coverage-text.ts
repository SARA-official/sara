/** Compatibility for the explicitly identified machine coverage notices, never source prose. */
function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function count(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null
}

function bucket(coverage: Record<string, unknown>, name: string): number | null {
  const nested = record(coverage[name])
  return 'count' in nested ? count(nested.count) : count(coverage[`${name}_count`])
}

export function researchCoverageText(text: string, rawCoverage?: unknown): string {
  const coverage = record(rawCoverage)
  if (text === 'Coverage is not complete; absence of a finding is not evidence of absence.') {
    const completed = bucket(coverage, 'completed'), pending = bucket(coverage, 'pending'), blocked = bucket(coverage, 'blocked')
    const uncovered = bucket(coverage, 'uncovered')
    const total = completed !== null && pending !== null && blocked !== null ? completed + pending + blocked : null
    return (total !== null ? `${completed} von ${total} erfassten Suchbereichen abgeschlossen; ${pending} offen, ${blocked} blockiert. `
      : 'Die Abdeckung ist unvollständig; die Zahl abgeschlossener und offener Suchbereiche wurde nicht gemeldet. ') +
      (uncovered !== null ? `${uncovered} Bereiche sind nicht vollständig abgedeckt. ` : '') +
      'Ein fehlender Befund belegt nicht, dass es keine passenden Inhalte gibt.'
  }
  if (text === 'Some named participants have no explicit address; no incomplete participant filter was applied and all unresolved alternatives remain in scope.') {
    return 'Nicht alle Teilnehmerangaben haben eine eindeutige E-Mail-Adresse; die Anzahl wurde nicht gemeldet. Daher wurde kein unvollständiger Teilnehmerfilter angewandt; ungeklärte Varianten blieben im Suchumfang.'
  }
  if (text === "Only the acting user's own active mailboxes were read; other workspace members' mailboxes are outside this read.") {
    return 'Die Suche war auf die eigenen aktiven Postfächer beschränkt; die Postfachanzahl wurde nicht gemeldet. Postfächer anderer Mitglieder wurden nicht gelesen.'
  }
  if (text === 'Only active mailboxes owned by the acting user or explicitly granted for reading were read; all other mailboxes are outside this read.') {
    return 'Die Suche war auf eigene oder ausdrücklich zum Lesen freigegebene aktive Postfächer beschränkt; die Postfachanzahl wurde nicht gemeldet. Andere Postfächer wurden nicht gelesen.'
  }
  if (/^The acting user has no active connected mailbox(?: available for reading)? in this workspace, so no mail was read\./.test(text)) {
    return '0 aktive Postfächer für diese Suche verfügbar; es wurden keine Mails gelesen. Das belegt nicht, dass es keine passenden Mails gibt.'
  }
  if (text === 'None of the requested source accounts is an active mailbox of the acting user, so no mail was read. This is not evidence that no such mail exists.') {
    return '0 der angefragten Postfächer sind für diese Suche verfügbar; es wurden keine Mails gelesen. Die Zahl der angefragten Postfächer wurde nicht gemeldet. Das belegt nicht, dass es keine passenden Mails gibt.'
  }
  const dropped = text.match(/^(\d+) requested source account\(s\) are not an active mailbox (?:of the acting user|the acting user may read) and were not read\.$/)
  if (dropped) return `Gemeldete angefragte Postfächer ohne Leseberechtigung: ${dropped[1]}; sie wurden nicht gelesen. Die vollständige Zahl wurde in diesem Altstand nicht gemeldet.`
  return text
}

/** One audit disclosure; an index check is never represented as a factual research finding. */
export function researchCoverageAudit(raw: unknown, findings: readonly unknown[]): string | null {
  const audit = record(raw)
  const checked = count(audit.messages_checked), withRefs = count(audit.messages_with_indexed_participants)
  const withoutRefs = count(audit.messages_without_indexed_participants)
  if (checked !== null && withRefs !== null && withoutRefs !== null && checked === withRefs + withoutRefs) {
    return `Beteiligtenindex: ${checked} Mailkandidaten geprüft, ${withRefs} mit indexierten Beteiligtenverweisen, ${withoutRefs} ohne. Dies ist keine inhaltliche Befundprüfung.`
  }
  const visible = findings.filter(item => record(item).finding_kind === 'coverage').length
  return visible ? `Beteiligtenindex: ${visible} Prüfvermerke in dieser Ansicht; die Gesamtzahl wurde nicht gemeldet. Dies ist keine inhaltliche Befundprüfung.`
    : 'Beteiligtenindex: Für diesen Stand wurde keine vollständige Prüfzahl gemeldet. Indexprüfungen sind keine inhaltlichen Befunde.'
}
