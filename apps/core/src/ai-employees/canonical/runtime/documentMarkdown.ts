// The file view as text. The view already groups the formats of one revision, folds test files and
// names origin and gaps; this only writes it down. A file keeps its handle for links to it.
import { workspaceRecordSourceTitle } from '@sara/contracts'
import type { CitationHeading } from '../session/knowledgeCitations'
import { object } from '../sdk/returnedPages'
import { literal } from '../start/firstInputMarkdown'
import { BY_NUMBER, DATA_ONLY, printer, readNotes, recordFields, type Printer } from './recordMarkdown'
import { quoteLines, searchContent, visibleTitle } from './searchContent'

type Row = Record<string, unknown>
const rows = (value: unknown): Row[] => Array.isArray(value) ? value.filter(object) : []
const quote = quoteLines
// The heading, the text block or one sentence for the whole page says these.
const ITEM = new Set(['Datei', 'Titel', 'Inhalt', 'Inhaltsteile', 'WeitererInhalt', 'Gruppenabruf', 'Hinweis', 'Öffnen', 'Dateilinks', 'Format', 'Art', 'Datum'])

// The file reader and the file view speak German. Here they say the same in the short words of the other views.
// A sentence that repeats the counts, or speaks of something this page does not have, is left out.
const NOTES: [RegExp, string][] = [
  [/^Von der KI-Nutzung ausgenommene oder gelöschte Dateien .*$/s, 'Files that are deleted or excluded from AI use are left out, and how many is not told. Attachments follow the mailboxes this user may read.'],
  [/^Eigenständige Folienbilder, Ordnerbäume .*$/s, 'Slide images, folder trees and older versions of a file are not listed.'],
  [/^Weitere Präsentationen aus derselben Aufnahme sind getrennte .*$/s, 'RELATED'],
  [/^Wenn Kopienzahlen vorhanden sind, .*$/s, 'COPIES'],
  [/^Alle Bearbeitungsstände außer gelöschten Dateien sind zugelassen\.$/, ''],
  [/^Angewendeter Bearbeitungsstand: fertig\.$/, 'Only finished files.'],
  [/^Angewendeter Bearbeitungsstand: (.*)\.$/, 'Only files in the state "$1".'],
  [/^Die Auswahl ist auf deine eigenen Dateien beschränkt\.$/, 'Only the user’s own files.'],
  [/^Angewendeter Dateitypfilter: (.*?)\. Die Zuordnung .*$/s, 'Only this kind of file: $1.'],
  [/^Dateiauswahl: (.*)\. Mehrere Auswahlkriterien .*$/s, 'A file is listed when any of these holds: $1.'],
  [/^Zeitraum: (.*?)\. Bei E-Mail-Bezügen .*$/s, 'Period: $1. For a mail attachment the date of the mail counts, else the date of the file.'],
  [/^Gelesen wurden die gespeicherte Beschreibung und der verfügbare Text .*$/s, 'Read is the stored text of a file, not its original or its images.'],
  [/^Dateitext: Zeichen 1 bis (\d+) von \1 gelesen; 0 .*$/s, ''],
  [/^Dateitext: Zeichen (\d+) bis (\d+) von \2 gelesen; .*$/s, 'Characters $1 to $2 of the text, it ends here.'],
  [/^Dateitext: Zeichen (\d+) bis (\d+) von (\d+) gelesen; .*$/s, 'Characters $1 to $2 of $3. For the rest repeat the same read with page next.'],
  [/^Diese Seite enthält keinen weiteren Dateitext; .*$/s, 'No further text on this page, all of it was on the pages before.'],
  [/^Für diese Dateifassung ist noch kein lesbarer Text .*$/s, 'This file has no readable text yet, so its content was not read.'],
  [/^Der gespeicherte Textauszug ist unvollständig .*$/s, 'The stored text is incomplete or unchecked. What is missing here can still be in the file.'],
  [/^Der verfügbare Text ist lesbar; .*$/s, 'The text can be read, but it is not proven to hold everything the file and its images say.'],
  [/^Es ist keine zusätzliche Beschreibung gespeichert\.$/, ''],
  [/^Beschreibung: Zeichen 1 bis (\d+) von \1 gelesen; 0 .*$/s, ''],
  [/^Beschreibung: Zeichen (\d+) bis (\d+) von (\d+) gelesen; .*$/s, 'Description, characters $1 to $2 of $3.'],
  [/^Diese Seite enthält keine weiteren Zeichen der Beschreibung; .*$/s, ''],
  [/^Die Beschreibung wird auf einer weiteren Seite fortgesetzt\.$/, 'The description goes on, repeat the same read with page next.'],
  [/^Weiterer Dateiinhalt steht auf den folgenden Seiten\.$/, 'The text goes on, repeat the same read with page next.'],
  [/^Dies ist eine Fortsetzung; .*$/s, 'A later page: the parts read before are not repeated.'],
  [/^Die Dateisuche hat auch nach einer Wiederholung ihre Zeitgrenze erreicht\..*$/s, 'The file search hit its time limit twice. Only what is shown was read, this is no empty result.'],
  [/^Die Dateisuche wurde nach einem Leseversuch mit (\S+) s Frist abgebrochen .*$/s, 'The file search stopped at its time limit of $1 s. Only what is shown was read, this is no empty result. Do not repeat it unchanged, name the gap.'],
  [/^Enthalten sind der vollständig verfügbare gespeicherte Text .*$/s, 'Each file comes with its stored text, not with its original or its images.'],
  [/^Gelesen wurde die PDF-Textebene; .*$/s, 'Read is the text layer of the PDF. Text that stands only in an image was not recognised.'],
  [/^Der Inhalt dieser Datei wurde noch nicht ausgelesen\..*$/s, 'its content has not been extracted yet.'],
  [/^Dies ist eine Metadatensuche: .*$/s, 'The words were also looked for in the texts, but no text is shown here. Open a file to read it.'],
  [/^Dies ist ausschließlich eine Dateinamenliste .*$/s, 'Only names and origin are listed. Open a file to read it.'],
  [/^Aus Aufnahmen abgeleitete Dateien ohne gespeicherten Text .*$/s, 'Files made from a recording are not listed while they have no text. The recording itself can be found.'],
  [/^Diese Dateisuche umfasst Dokumente und Audio mit gespeichertem Text\..*$/s, 'Documents and recordings with stored text were searched. A recording without text is not listed, so it can exist.'],
  [/^Die Inhaltssuche prüfte gespeicherte Textauszüge .*$/s, 'The words were looked for in stored texts. Images and files without a complete text were not searched.'],
  [/^Es wurde keine Gesamtzahl aller zugelassenen Dateien ermittelt; .*$/s, 'The total number of files was not counted.'],
  [/^(?:Weitere passende Dateien sind über die Fortsetzung erreichbar|Für den vollständigen Dateibestand ist die normale Dateiliste)\b.*$/s, ''],
  [/^Diese Fortsetzung umfasst nur Dateien nach der vorherigen Seite; .*$/s, 'A later page: the files before it are not repeated.'],
  [/^0 ausgewählte und lesbare Dateien sind noch nicht fertig .*$/s, ''],
  [/^(\d+) ausgewählte und lesbare Dateien sind noch nicht fertig .*$/s, '$1 matching files are not finished yet and left out.'],
  [/^Bei (\d+) ausgewählten und lesbaren Dateien ist die Verarbeitung gescheitert; sie .*$/s, 'Processing failed for $1 more matching files, they are left out. Without the status filter they are listed, and opening one gives the reason.'],
  [/^Bei (\d+) ausgewählten und lesbaren Dateien ist die Verarbeitung gescheitert\. .*$/s, 'Processing failed for $1 of the matching files. Opening one gives the reason.'],
  [/^(?:Wie viele Dateien wegen ihres Bearbeitungsstands|Die Zahl ausgeschlossener Dateien mit anderem Bearbeitungsstand) .*$/s, 'How many unfinished files were left out was not counted.'],
  [/^Die Reihenfolge verbindet Worttreffer mit der Bedeutungssuche .*$/s, 'Searched by words and by meaning, best match first.'],
  [/^Die Bedeutungssuche war hier nicht verfügbar; .*$/s, 'Searched by words only, the search by meaning was not available.'],
  [/^(?:Dateien ohne aktuellen Bedeutungsindex und ohne Worttreffer|Fehlender Suchindex und noch nicht ausgelesene) .*$/s, 'Files that are not prepared for the search can be missing. How many is not known.'],
  [/^Die Wort- und Bedeutungssuche lieferte keinen aktuellen Kandidaten\..*$/s, 'The search found nothing. Shown instead are files with a text, they are no matches.'],
  [/^Geprüfte Rohzahlen können Testdaten enthalten; .*$/s, 'Counts can include test files. They are no real files.'],
]
const SELECTED: [string, string][] = [['Dateiname oder Titel enthält', 'the name or title contains'], ['gespeicherter Text oder verfasster Artefakt-Quelltext enthält', 'its text contains'],
  ['Dateien mit Bezug zur ausgewählten E-Mail', 'it belongs to the chosen mail'], ['Dateien mit Bezug zum ausgewählten E-Mail-Verlauf', 'it belongs to the chosen mail conversation'], ['Dateien mit Bezug zum ausgewählten Kontakt', 'it belongs to the chosen contact'],
  ['Dateien mit Bezug zum Kontakt', 'it belongs to the contact'], ['Dateien mit Bezug zur ausgewählten Firma', 'it belongs to the chosen company'], ['Dateien mit Bezug zur Firma', 'it belongs to the company'], [' ODER ', ' or ']]
export function fileNote(note: string): string {
  for (const [shape, words] of NOTES) if (shape.test(note)) {
    const said = note.replace(shape, words)
    // The searched words stand in „“ and stay as they are.
    return note.startsWith('Dateiauswahl: ') ? said.split(/(„[^“]*“)/).map((part, at) => at % 2 ? part : SELECTED.reduce((text, [de, en]) => text.replaceAll(de, en), part)).join('') : said
  }
  return note
}

/** The counts of the page in one line. A page can be incomplete without a next one, for example after a file whose stored text is incomplete. */
function fileScope(text: string, more: boolean): string {
  const counts = /^(\d+) gruppierte Einträge (?:aus (\d+) Datei-Ausgaben dieser Seite(?: aus (\d+) geprüften Treffern)?|mit Metadaten für alle (\d+) Datei-Ausgaben)/.exec(text)
  if (!counts) return text
  const [, files, outputs, checked, listed] = counts, one = files === '1'
  return [files + (one ? ' file' : ' files') + ' shown', outputs !== undefined && outputs !== files && 'in ' + outputs + ' formats or versions', checked && checked + ' matches checked',
    listed && 'metadata of ' + listed + ' related files, their text is not read yet', more ? 'not complete, more with page next' : text.includes('Die Suche oder Lektüre ist unvollständig') ? 'no further page, but not complete: name what stays open' : 'no further page'].filter(Boolean).join(' · ')
}
const LABELS: Record<string, string> = { Herkunft: 'from', 'PDF-Seiten (physisch)': 'pages', 'PDF-Seitenzahlen (widersprüchlich)': 'page counts that contradict each other', Folien: 'slides', 'Folienumfänge': 'slide counts',
  'Dateien mit gleichem gespeichertem Text': 'files with the same stored text', Kopien: 'copies', Beschreibung: 'description', Beigaben: 'also stored', 'Erstellaufträge': 'requests it was made from', Ausgangsdatei: 'made from', Ausgangsdateien: 'made from',
  Lesehinweise: 'note', Dateiausgabenposition: 'position', Dateiausgabenpositionen: 'positions' }
/** The fields of a file under English names. What only explains a count is left out. */
const labelled = (file: Row): Row => Object.fromEntries(Object.entries(file).filter(([key]) => key !== 'Seitenzählung' && key !== 'Page fact index')
  .map(([key, value]) => [LABELS[key] ?? key, Array.isArray(value) ? value.map(entry => typeof entry !== 'string' ? entry : key === 'Lesehinweise' ? fileNote(entry)
    : key === 'Herkunft' ? entry.replace(/^Mailanhang von /, 'mail attachment from ') : key === 'Beigaben' ? entry.replace('Folienbilder', 'slide images').replace('PDF vorhanden', 'a PDF') : entry).filter(Boolean) : value]))
/** Amounts and dates by page, found by the reader. The text below stays the source. */
function pageFacts(index: unknown, print: Printer): string {
  if (!object(index)) return ''
  const { notice: _notice, scope: _scope, range_start: from, range_end: to, formats: _formats, shown, of, truncated, pages, ...rest } = index
  return ['Page fact index: ' + shown + ' of ' + of + ' amounts, dates and numbered positions of characters ' + from + ' to ' + to + (truncated === true ? ', more exist in the text' : '') +
    '. Name the page for every amount you use, and call a number you worked out calculated.', ...rows(pages).map(entry => '- ' + recordFields(entry, print).join(' · ').replace(/^Page /, '')), ...recordFields(rest, print)].filter(Boolean).join('\n')
}

export function documentMarkdown(page: Row, view: Row, cite?: CitationHeading): string | undefined {
  if (view.document_view !== true || !Array.isArray(view.records)) return
  const print = printer(page, cite)
  const whole = Array.isArray(view.Lesehinweise) && view.Lesehinweise.some(note => /^Dateitext: Zeichen 1 bis (\d+) von \1 gelesen; 0 /.test(String(note)))
  const item = (file: Row) => {
    const handles = (Array.isArray(file.Dateien) ? file.Dateien : [file.Datei]).filter((handle): handle is string => typeof handle === 'string' && handle.startsWith('datei_'))
    const source = object(file.sourceRecord) ? file.sourceRecord : undefined
    const unread = source && !source.content && !source.extracted_text && !Array.isArray(source.fragments)
    const number = source ? cite?.(workspaceRecordSourceTitle(source), source.ref).trim() : ''
    const links = [file.Öffnen, ...rows(file.Dateilinks).map(link => [link.Öffnen, link.Format].filter(Boolean).join(' '))].filter((link): link is string => typeof link === 'string')
    const parts = rows(file.Inhaltsteile)
    return ['### ' + [number, literal(visibleTitle(String(file.Titel ?? 'Datei ohne Titel')))].filter(Boolean).join(' '),
      [file.Art, file.Format !== file.Art && file.Format, file.Datum, handles.join(', ')].filter(value => typeof value === 'string' && value).join(' · '),
      links.length && 'Link for the answer: ' + [...new Set(links)].join(', '),
      ...recordFields(labelled(file), print, ITEM), pageFacts(file['Page fact index'], print), object(file.Gruppenabruf) && 'Related files of the same mail or recording: read_mode enumeration with record_ref ' + (number || handles[0]) + '.',
      typeof file.Inhalt === 'string' && (unread ? 'Text not read: ' + searchContent(fileNote(file.Inhalt)) : (whole ? 'Whole stored text\n' : 'Text\n') + quote(file.Inhalt)), ...(Array.isArray(file.WeitererInhalt) ? file.WeitererInhalt : []).map(text => 'Text\n' + quote(String(text))),
      ...parts.map(part => String(part.Feld) + ', characters ' + String(part.Zeichen) + '\n' + quote(String(part.Text ?? ''))),
      parts.length && typeof file.Hinweis === 'string' && file.Hinweis].filter(Boolean).join('\n')
  }
  const known = new Set(['document_view', 'records', 'Abdeckung', 'Lesehinweise', 'Weiterlesen', 'read_adapter_meta', 'test_data', 'Weitere Präsentationen aus derselben Aufnahme'])
  const related = view['Weitere Präsentationen aus derselben Aufnahme'], tests = object(view.test_data) ? view.test_data : undefined
  const scope = object(view.read_adapter_meta) && object(view.read_adapter_meta.coverage) ? view.read_adapter_meta.coverage : {}
  const counted = rows(view.records).some(file => file.Kopien !== undefined || file['Dateien mit gleichem gespeichertem Text'] !== undefined)
  const word = (note: string) => { const said = fileNote(note)
    return said === 'RELATED' ? object(related) ? 'Other presentations of the same recording stand below, they are no matches of the search.' : ''
      : said === 'COPIES' ? counted ? 'Files with the same stored text need not be the same file.' : '' : said }
  const more = scope.has_more === true, scoped = fileScope(String(view.Abdeckung ?? ''), more)
  return ['## Documents', scoped, more && !scoped.includes('page next') && 'More available, repeat the same read with page next.',
    readNotes({ limitations: view.Lesehinweise }, cite, view.records.length && cite ? [BY_NUMBER] : [], word).join('\n'),
    view.records.length > 0 && DATA_ONLY, ...rows(view.records).map(item),
    object(related) && [typeof related.Hinweis === 'string' && related.Hinweis, ...rows(related.Einträge).flatMap(entry => rows(entry.Präsentationen).length ? rows(entry.Präsentationen).map(item) : [item(entry)])].filter(Boolean).join('\n\n'),
    tests && tests.collapsed_count + ' test files are not listed: ' + (Array.isArray(tests.Dateigriffe) ? tests.Dateigriffe.join(', ') : '') + '.',
    ...recordFields(Object.fromEntries(Object.entries(view).filter(([key]) => !known.has(key))), print)].filter(Boolean).join('\n\n')
}
