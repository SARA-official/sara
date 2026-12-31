/** Display-only translations of canonical read notices. Stored evidence stays unchanged. */
const NOTICES: Readonly<Record<string, string>> = {
  PREPARED_GENERATION_MISSING: 'Eine vorbereitete Wissenszusammenstellung liegt noch nicht vor.',
  PREPARED_GENERATION_NOT_CURRENT: 'Die vorbereitete Wissenszusammenstellung ist nicht auf dem aktuellen Stand.',
  'Ordered by urgency (urgent, high, medium, low), then by due date with undated tasks last, then by most recently updated. coverage.urgent_count, high_count and total_count are exact for the whole requested scope, independent of the page.':
    'Sortiert nach Dringlichkeit (dringend, hoch, mittel, niedrig), dann nach Fälligkeit mit Aufgaben ohne Fälligkeitsdatum am Ende, danach nach letzter Aktualisierung. Die Anzahlen dringender und hoch priorisierter Aufgaben sowie die Gesamtzahl sind exakt für den gesamten angefragten Umfang, unabhängig von der angezeigten Seite.',
  'Association ref/name pairs are explicit: a null ref means no assignment; a non-null ref with a null name means the related name was not readable. No board is labelled Nicht zugewiesen, a system or absent hat kein Hut. Other fields with no value are absent; truncated_fields lists every field cut by this projection.':
    'Zuordnungen werden als Referenz und Name angegeben: Eine fehlende Referenz bedeutet keine Zuordnung; bei vorhandener Referenz und leerem Namen war der zugehörige Name nicht lesbar. Ohne Board lautet die Anzeige „Nicht zugewiesen“, bei einem System-Hut oder fehlendem Hut „kein Hut“. Andere Felder ohne Wert fehlen. Alle in dieser Vorschau gekürzten Felder sind am Datensatz aufgeführt.',
  'Soft-deleted tasks are outside every task read, and this read discloses nothing about them.':
    'Als gelöscht markierte Aufgaben sind von jeder Aufgabenabfrage ausgeschlossen; diese Abfrage gibt keine Auskunft über sie.',
  'The named person did not resolve to exactly one identity, so no task set was read.':
    'Die genannte Person konnte keiner eindeutigen Identität zugeordnet werden; deshalb wurden keine Aufgaben gelesen.',
  'The named person did not resolve to any known identity, so no task set was read.':
    'Die genannte Person konnte keiner bekannten Identität zugeordnet werden; deshalb wurden keine Aufgaben gelesen.',
  'Ordered by when the task row last changed. It reports THAT a task changed, never what changed on it or who changed it: this read carries no field-level history.':
    'Sortiert nach der letzten Änderung der Aufgabe. Angegeben wird nur, dass sie geändert wurde, nicht was oder durch wen; diese Abfrage enthält keinen Änderungsverlauf einzelner Felder.',
  'This is a continued page: the reported match and omitted counts describe what remains beyond the presented cursor, not the whole scan.':
    'Dies ist eine Folgeseite: Die angegebenen Treffer- und Auslassungszahlen beschreiben die nach der aktuellen Seitenposition verbleibenden Aufgaben, nicht die gesamte Abfrage.',
  'Further tasks match this predicate beyond the returned window. Continue with the returned continuation token in task_cursor, repeating due_range, assignee and task_filters unchanged, rather than answering as if the set ended here.':
    'Weitere Aufgaben entsprechen den Filtern und liegen außerhalb des angezeigten Ausschnitts. Mit der bereitgestellten Fortsetzung und unverändertem Fälligkeitszeitraum, unveränderter Zuständigkeit und unveränderten Aufgabenfiltern weiterlesen; die Auswahl endet hier noch nicht.',
  'Further tasks exist beyond this page; they are not silently included in the shown selection. Continue with task_cursor and unchanged read_mode, assignee and task_filters ONLY on an explicit request for more/all tasks ("zeig alle"). Match and omitted counts on continued pages describe the remaining tasks.':
    'Es gibt weitere Aufgaben außerhalb dieser Seite; sie sind in der angezeigten Auswahl nicht enthalten. Nur auf ausdrücklichen Wunsch nach weiteren oder allen Aufgaben („zeig alle“) mit der bereitgestellten Fortsetzung und unveränderter Abfrageart, Zuständigkeit und unveränderten Aufgabenfiltern weiterlesen. Treffer- und Auslassungszahlen auf Folgeseiten beschreiben die verbleibenden Aufgaben.',
  'Further tasks match this predicate beyond the returned window. Continue with task_cursor and unchanged read_mode, assignee and task_filters. Match and omitted counts on continued pages describe the remaining tasks.':
    'Weitere Aufgaben entsprechen den Filtern und liegen außerhalb des angezeigten Ausschnitts. Mit der bereitgestellten Fortsetzung und unveränderter Abfrageart, Zuständigkeit und unveränderten Aufgabenfiltern weiterlesen. Treffer- und Auslassungszahlen auf Folgeseiten beschreiben die verbleibenden Aufgaben.',
}

// Same German vocabulary as the existing Core answer presenter; no prose inference.
const TASK_STATUS_LABELS: Readonly<Record<string, string>> = {
  todo: 'offen', in_progress: 'in Arbeit', review: 'in Prüfung', backlog: 'Rückstand',
  done: 'abgeschlossen', cancelled: 'abgebrochen',
}
function statusLabels(statuses: string): string {
  return statuses.split(', ').map(status => Object.prototype.hasOwnProperty.call(TASK_STATUS_LABELS, status)
    ? TASK_STATUS_LABELS[status] : status).join(', ')
}

function localizeNotice(value: string): string {
  if (Object.prototype.hasOwnProperty.call(NOTICES, value)) return NOTICES[value]
  let match = /^This read covered tasks in status (.+); a task in any other status is outside it and its absence here says nothing about it\.$/.exec(value)
  if (match) return `Diese Abfrage umfasst Aufgaben mit Status ${statusLabels(match[1])}. Aufgaben mit anderem Status liegen außerhalb des Umfangs; ihr Fehlen hier sagt nichts über sie aus.`
  match = /^Tasks without a due date are outside this scan by definition: (\d+) task\(s\) in status (.+) matching the same filters carry no due date and were not examined here\. Use read_mode=open_enumeration to reach them\.$/.exec(value)
  if (match) return `Aufgaben ohne Fälligkeitsdatum sind von dieser Abfrage ausgeschlossen: ${match[1]} Aufgaben mit Status ${statusLabels(match[2])} und denselben Filtern haben kein Fälligkeitsdatum und wurden hier nicht geprüft. Sie sind über die Abfrage offener Aufgaben erreichbar.`
  match = /^Task records are returned at preview level: the title is cut to (\d+) characters, next_action to (\d+) and blocked_reason to (\d+), and the description and definition_of_done text was not returned at all\. read_mode=detail on a record_ref returns the first (\d+) characters of both\.$/.exec(value)
  if (match) return `Aufgaben werden als Vorschau angezeigt: Titel sind auf ${match[1]} Zeichen, nächste Schritte auf ${match[2]} und Blockierungsgründe auf ${match[3]} gekürzt. Beschreibung und Erledigungskriterien sind nicht enthalten. Die Detailabfrage der jeweiligen Aufgabe liefert die ersten ${match[4]} Zeichen beider Felder.`
  match = /^Task records are returned at preview level: the title is cut to (\d+) characters, next_action to (\d+) and blocked_reason to (\d+), and the description and definition_of_done text was not returned at all\. read_mode=detail on a record_ref returns every text whole\.$/.exec(value)
  if (match) return `Aufgaben werden als Vorschau angezeigt: Titel sind auf ${match[1]} Zeichen, nächste Schritte auf ${match[2]} und Blockierungsgründe auf ${match[3]} gekürzt. Beschreibung und Erledigungskriterien sind nicht enthalten. Die Detailabfrage der jeweiligen Aufgabe liefert alle Texte vollständig.`
  match = /^Task records are returned at preview level: the title is cut to (\d+) characters, next_action to (\d+) and blocked_reason to (\d+), and the description and definition_of_done carry only their first (\d+) characters\. Every cut field is marked on the record\.$/.exec(value)
  if (match) return `Aufgaben werden als Vorschau angezeigt: Titel sind auf ${match[1]} Zeichen, nächste Schritte auf ${match[2]} und Blockierungsgründe auf ${match[3]} gekürzt. Beschreibung und Erledigungskriterien enthalten jeweils nur die ersten ${match[4]} Zeichen. Jedes gekürzte Feld ist am Datensatz gekennzeichnet.`
  match = /^More than (\d+) tasks match this read's filters\. The examined and omitted counts are capped at that ceiling and are a floor, not a total; narrow the filters for an exact figure\.$/.exec(value)
  if (match) return `Mehr als ${match[1]} Aufgaben entsprechen den Filtern. Die Anzahlen geprüfter und ausgelassener Aufgaben sind an dieser Grenze gedeckelt und damit Untergrenzen, keine Gesamtzahlen. Engere Filter liefern eine exakte Anzahl.`
  match = /^PREFERENCE_VALUE_UNREADABLE:(.+)$/.exec(value)
  if (match) return `Ein gespeicherter Präferenzwert ist nicht lesbar (Wissenseinheit: ${match[1]}).`
  return value
}

/** Keep every notice, its order and unknown details; do not mutate the saved payload. */
export function localizeBriefingLimitations(values: readonly string[]): string[] {
  return values.map(localizeNotice)
}
