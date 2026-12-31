import { preparedOperationDescriptions } from '@sara/contracts'
import type { z } from 'zod'
import type { CanonicalAgentRegistryToolName } from '../tools/registry'
import type { workspaceReadSingleSchema } from '../tools/schemas'

export interface DirectoryText {
  readonly en: string
  readonly de: string
  readonly additionalActions?: readonly DirectoryText[]
}

export type WorkspaceReadDomain = z.infer<typeof workspaceReadSingleSchema>['domain']
export type CatalogDomain = Exclude<WorkspaceReadDomain, 'contact' | 'initiative'> | 'person' | 'topic'

/** Only the two legacy domain aliases differ from their glossary keys. */
export function catalogDomainKey(domain: WorkspaceReadDomain): CatalogDomain {
  return domain === 'contact' ? 'person' : domain === 'initiative' ? 'topic' : domain
}

export function directoryTextLines(text: DirectoryText, locale: 'en' | 'de'): string[] {
  return [text[locale], ...(text.additionalActions ?? []).flatMap(action => directoryTextLines(action, locale))]
}

/** Concise locale labels attached to registry operations; complete descriptions stay in the registry. */
export const REQUEST_USER_APPROVAL_DESCRIPTION = "Create a pending approval block in the current chat that lists the exact proposed effects. Only the user can accept or decline it by clicking in chat. You cannot approve or decline it, and this tool does not execute the effects. In the next chat turn you receive the user's decision and the execution result. The routine_delete kind moves the listed routines already marked for deletion to the trash if the user accepts. Use selection all_pending to group every current pending routine deletion request. Declining keeps them paused. Accept applies to the checked entries and declines the rest. An unanswered proposal stays open without expiring. Proposing the same effect for the same object reuses its open block. Do not ask again about a declined entry. Use withdraw_approval_id to withdraw your own open proposal; withdrawal does not run or decline its effects." +
  ' Use subject only for email_draft. Use kind prepared with effects, each with a unique id, exact target_ref and source_refs from current Core reads (record or event handles), after, reason, depends_on IDs and retained_refs (empty except for retained calendar series). Use the existing linked Today decision when present. ' +
  Object.entries(preparedOperationDescriptions).map(([kind, text]) => kind + ' — ' + text).join(' ')

export const TOOL_DIRECTORY_TEXTS = {
  request_user_approval: {
    en: REQUEST_USER_APPROVAL_DESCRIPTION,
    de: 'Erstelle im aktuellen Chat eine Freigabebox mit der vollständigen Liste der vorgeschlagenen Wirkungen. Nur der Nutzer entscheidet per Klick. Die Annahme gilt für angehakte Einträge, der Rest gilt als abgelehnt. Eine unbeantwortete Box bleibt offen. Derselbe Vorschlag für denselben Eintrag verwendet die offene Box weiter. Frage zu einem abgelehnten Eintrag nicht erneut. Verwende withdraw_approval_id, um deinen eigenen offenen Vorschlag zurückzuziehen. Im nächsten Chat-Zug erhältst du den Entscheid und das Ergebnis. Bei routine_delete gruppiert selection all_pending alle aktuellen Löschanfragen für Routinen. Angenommene Routinen kommen in den Papierkorb. Abgelehnte Routinen bleiben pausiert. Mit prepared lassen sich Aufgaben, Routinen, Kalenderänderungen und ungesendete Entwürfe verbinden.',
  },
  memory_commit: { en: 'Save memory and scratchpad after reply', de: 'Wissen und Scratchpad nach der Antwort speichern' },
  calculate: { en: 'Calculate amounts, rates and time gaps', de: 'Beträge, Prozente und Zeitabstände berechnen' },
  knowledge_remember: { en: 'Save facts, preferences, conventions or rules', de: 'Wissenseinträge, Präferenzen, Gepflogenheiten oder Arbeitsnotizen merken' },
  knowledge_correct: { en: 'Correct knowledge with history', de: 'Einen Wissenseintrag mit Verlauf korrigieren' },
  knowledge_retract: { en: 'Withdraw knowledge with history', de: 'Einen Wissenseintrag mit Verlauf zurückziehen' },
  get_my_capabilities: {
    en: 'Find a tool by what it does and load its exact inputs',
    de: 'Ein Werkzeug nach seiner Wirkung finden und seine genauen Angaben laden',
    additionalActions: [
      { en: 'Check operation availability', de: 'Verfügbarkeit von Operationen lesen' },
      { en: 'Read required operation inputs', de: 'Nötige Angaben einer Operation lesen' },
    ],
  },
  helper_run_start: { en: 'Start a separate helper run in the background', de: 'Einen getrennten Hilfslauf im Hintergrund starten' },
  helper_run_cancel: { en: 'Cancel your own helper run', de: 'Einen eigenen Hilfslauf abbrechen' },
  team_message_send: { en: 'Message an AI employee', de: 'Eine Nachricht an eine:n KI-Mitarbeiter:in senden' },
  team_work_discover: { en: 'Find team and delegated tasks', de: 'Aufgaben des Teams und eigene delegierte Aufgaben durchsuchen' },
  team_work_claim: { en: 'Claim a task', de: 'Eine Aufgabe selbst übernehmen' },
  team_work_release: { en: 'Release your claimed task', de: 'Eine selbst übernommene Aufgabe an das Team zurückgeben' },
  task_delegate_employee: { en: 'Delegate a task to an AI employee', de: 'Eine Aufgabe an eine:n andere:n KI-Mitarbeiter:in delegieren' },
  chat_message_create: { en: 'Reply with sources and limits', de: 'Eine Chat-Antwort mit Quellen und relevanten Grenzen anlegen' },
  email_draft_create: { en: 'Draft email for preview or mailbox', de: 'Einen Mailentwurf als Vorschau oder im Postfach anlegen' },
  email_draft_review_comment: {
    en: 'Add your own review comment to an email draft',
    de: 'Einen eigenen Prüfkommentar an einem Mailentwurf speichern',
  },
  project_work_read: {
    en: 'Read orders with a number like SARA-57, Themen, and what waits for the owner',
    de: 'Aufträge mit Nummer wie SARA-57, Themen und was auf den Eigentümer wartet lesen',
  },
  project_work_change: {
    en: 'Create, change and comment on orders with a number like SARA-57, Themen and Meilensteine',
    de: 'Aufträge mit Nummer wie SARA-57, Themen und Meilensteine anlegen, ändern und kommentieren',
  },
  initiative_create: { en: 'Create initiative', de: 'Eine Initiative anlegen' },
  board_create: { en: 'Create board', de: 'Ein Board anlegen' },
  board_field_create: { en: 'Propose a record type or create a board field', de: 'Einen Datensatztyp vorschlagen oder ein Board-Feld anlegen' },
  board_field_update: { en: 'Propose a record type change or update a board field', de: 'Eine Typänderung vorschlagen oder ein Board-Feld ändern' },
  board_field_archive: { en: 'Propose archiving a record type or archive a board field', de: 'Typ-Archivierung vorschlagen oder ein Board-Feld archivieren' },
  board_field_options_replace: { en: 'Replace board field options', de: 'Alle Auswahloptionen eines Board-Felds ändern' },
  task_update: { en: 'Update task details', de: 'Aufgabendetails ändern',
    additionalActions: [
      { en: 'Change task board placement', de: 'Die Board-Zuordnung einer Aufgabe ändern' },
    ],
  },
  task_delete: { en: 'Move task to trash', de: 'Eine Aufgabe löschen (Papierkorb)' },
  task_create: { en: 'Create task or child task', de: 'Eine Aufgabe oder untergeordnete Aufgabe anlegen' },
  note_create: { en: 'Create /notes note on explicit request', de: 'Eine Notiz anlegen' },
  note_append: { en: 'Append text to a note', de: 'Eine Notiz mit einem zusätzlichen Textabschnitt ändern' },
  employee_hidden_work_create: { en: 'Start hidden background work for an AI employee', de: 'Verborgene Hintergrundarbeit für eine:n KI-Mitarbeiter:in anlegen' },
  task_subtask_create: { en: 'Add a task checklist item', de: 'Einen Checklistenpunkt zur aktiven Aufgabe anlegen' },
  task_subtask_update: { en: 'Update a checklist item', de: 'Einen Checklistenpunkt ändern' },
  task_subtask_complete: { en: 'Complete a checklist item', de: 'Einen Checklistenpunkt abschließen' },
  task_comment_create: { en: 'Comment on a task', de: 'Einen Aufgabenkommentar anlegen',
    additionalActions: [
      { en: 'Add a task handoff note', de: 'Eine Übergabenotiz zur Aufgabe anlegen' },
    ],
  },
  task_result_create: { en: 'Create task result with document or email', de: 'Ein Aufgabenergebnis mit seinem Dokument oder seiner Mail anlegen' },
  task_result_update: { en: 'Update a task result', de: 'Ein Aufgabenergebnis ändern' },
  task_result_finalize: { en: 'Finalize task result when outputs are ready', de: 'Ein Aufgabenergebnis bei fertigen erforderlichen Ausgaben abschließen' },
  artifact_create: { en: 'Create chart, diagram, page or document', de: 'Ein Diagramm, Schaubild, eine Seite oder ein Dokument erstellen' },
  audio_presentation_create: { en: 'Create a background presentation from audio', de: 'Eine Präsentation aus einer Audioaufnahme im Hintergrund erstellen' },
  presentation_create: { en: 'Create presentation from document, audio or text', de: 'Eine Präsentation aus einem Dokument, einer Aufnahme oder einem Text erstellen' },
  presentation_revise: { en: 'Revise a presentation', de: 'Eine Präsentation als neue Fassung ändern' },
  task_status_move: { en: 'Move task status', de: 'Den Zustand von Aufgaben ändern' },
  person_question_ask: { en: 'Ask for context or approval', de: 'Eine Person nach fehlendem Kontext oder Freigabe fragen' },
  task_wait: { en: 'Wait for work or task deadline', de: 'Auf andere Arbeit oder den Aufgabentermin warten' },
  crm_contact_lookup_one: { en: 'Read contact by reference', de: 'Einen Kontakt anhand seines Verweises lesen' },
  crm_contact_enrich_from_mail: { en: 'Fill missing contact details from mail', de: 'Fehlende Kontaktdaten anhand von Mailquellen ändern' },
  crm_contact_create: { en: 'Create contact', de: 'Einen Kontakt anlegen' },
  crm_contact_trash: { en: 'Move contact to trash', de: 'Einen Kontakt löschen (Papierkorb)' },
  crm_contact_merge: { en: 'Merge contacts', de: 'Ausgewählte Kontakte zusammenführen',
    additionalActions: [
      { en: 'Preview contact merge', de: 'Eine Vorschau der Kontaktzusammenführung lesen' },
    ],
  },
  crm_contact_update: { en: 'Update contact details', de: 'Kontaktdaten ändern' },
  crm_contact_photo_candidates: {
    en: "Find photos for a contact's profile picture",
    de: 'Bilder eines Kontakts für das Profilbild finden',
    additionalActions: [
      { en: 'Find pictures in emails sent by a contact', de: 'Bilder in Mails finden, die ein Kontakt gesendet hat' },
    ],
  },
  crm_contact_photo_set: { en: "Set a contact's profile photo", de: 'Profilbild eines Kontakts setzen' },
  crm_contact_lookup_many: { en: 'Read contacts by refs', de: 'Mehrere Kontakte anhand ihrer Verweise lesen' },
  crm_contact_search_text: { en: 'Search contacts by text', de: 'Kontakte mit Freitext durchsuchen' },
  email_thread_lookup_one: { en: 'Read email thread by page', de: 'Die Mails eines Mail-Verlaufs seitenweise lesen' },
  email_thread_lookup_many: { en: 'Read email threads by refs', de: 'Mehrere Mail-Verläufe anhand ihrer Verweise lesen' },
  email_thread_search_text: { en: 'Search email threads by text', de: 'Mail-Verläufe mit Freitext durchsuchen' },
  email_message_lookup_one: { en: 'Read email by reference', de: 'Eine Mail anhand ihres Verweises lesen' },
  email_message_lookup_many: { en: 'Read emails by refs', de: 'Mehrere Mails anhand ihrer Verweise lesen' },
  email_message_search: { en: 'Search email by terms, people, files or dates', de: 'Mails nach Begriffen, Personen, Anhängen und Datum durchsuchen' },
  email_message_search_text: { en: 'Search email by text', de: 'Mails mit Freitext durchsuchen' },
  evidence_research_start: { en: 'Start background evidence research', de: 'Eine Belegrecherche im Hintergrund anlegen' },
  evidence_research_status_read: { en: 'Read research progress, coverage and sources', de: 'Fortschritt, Abdeckung und Quellen einer Belegrecherche lesen' },
  evidence_report_create: { en: 'Create sourced evidence report, optional PDF', de: 'Einen Belegbericht mit Quellen und optionalem PDF erstellen' },
  connected_system_read: { en: 'Read records in connected business systems', de: 'Einträge in verbundenen Geschäftssystemen lesen',
    additionalActions: [
      { en: 'Search public web', de: 'Das öffentliche Web lesen' },
      { en: 'Search task topics', de: 'Aufgabenthemen lesen' },
    ],
  },
  workspace_read: {
    en: 'Read your own SARA data: emails, calendar, contacts, tasks, notes, documents, knowledge, boards and your own state',
    de: 'Eigene SARA-Daten lesen: Mails, Termine, Kontakte, Aufgaben, Notizen, Dokumente, Wissen, Boards und den eigenen Stand',
  },
  connected_result_read: { en: 'Read details of one hit from a connected-system search', de: 'Details eines Treffers aus einer Suche in verbundenen Systemen lesen' },
  connected_system_operations_list: { en: 'List what each connected system can read and its limits', de: 'Auflisten, was jedes verbundene System lesen kann und wo seine Grenzen liegen' },
  connected_record_find: { en: 'Find a customer, contact, interaction or invoice across connected systems', de: 'Kunden, Kontakte, Interaktionen oder Rechnungen über verbundene Systeme hinweg finden' },
  source_summary_create: { en: 'Summarize several independent sources with citations', de: 'Eine Zusammenfassung aus mehreren unabhängigen Quellen mit Belegen erstellen' },
  connected_search_status_read: { en: 'Read progress and coverage of a connected-system search', de: 'Fortschritt und Abdeckung einer Suche in verbundenen Systemen lesen' },
  connected_search_cancel: { en: 'Cancel a running connected-system search', de: 'Eine laufende Suche in verbundenen Systemen abbrechen' },
  connected_change_propose: { en: 'Propose a change in a connected system for human approval', de: 'Eine Änderung in einem verbundenen System zur Freigabe durch einen Menschen vorschlagen' },
  email_classification_read: { en: 'Read sender role, reply needs and bulk status', de: 'Bekannte Mailangaben lesen: Absenderrolle, Antwortbedarf und Massenmail-Status' },
  opportunity_research: { en: 'Find unanswered inbound opportunities', de: 'Übersehene unbeantwortete eingehende Geschäftschancen durchsuchen' },
  source_chain_trace: { en: 'Trace an item and its statements to their sources', de: 'Die Herkunft eines Eintrags und seiner Aussagen lesen' },
  signature_status_verification: { en: 'Check signature from page images', de: 'Aus Seitenbildern lesen, ob ein Dokument unterschrieben ist' },
  evidence_dossier_create: { en: 'Create an evidence dossier', de: 'Ein Belegdossier erstellen',
    additionalActions: [
      { en: 'Resume dossier research', de: 'Die Recherche eines Belegdossiers fortsetzen' },
    ],
  },
  evidence_dossier_get: { en: 'Read dossier with current source access', de: 'Ein Belegdossier mit aktuellem Quellenzugriff lesen' },
  item_find_by_name: { en: 'Find a known item by name', de: 'Bekannte Einträge nach einem passenden Namen durchsuchen' },
  relationship_propose: { en: 'Propose sourced relationship for review', de: 'Einen Beziehungsvorschlag mit Quellen zur Prüfung anlegen' },
  knowledge_entry_propose: { en: 'Propose sourced knowledge entry for review', de: 'Einen Vorschlag für einen Wissenseintrag mit Quellen zur Prüfung anlegen' },
  pending_proposals_read: { en: 'Read pending relationship and knowledge proposals', de: 'Offene Vorschläge für Beziehungen und Wissenseinträge lesen' },
  item_open_questions_read: { en: 'Read sourced facts, questions and conflicts about an item', de: 'Fakten mit Quellen, offene Fragen und Widersprüche zu einem bekannten Eintrag lesen' },
  uconnector_connection_action: { en: 'Search connected resources and operations', de: 'Verbundene Ressourcen und Operationen durchsuchen',
    additionalActions: [
      { en: 'Read connected references', de: 'Verbundene Verweise lesen' },
      { en: 'Read synced connected items', de: 'Synchronisierte verbundene Einträge lesen' },
    ],
  },
  calendar_event_lookup_many: { en: 'Search calendar events', de: 'Termine durchsuchen',
    additionalActions: [
      { en: 'Read event preparation', de: 'Terminvorbereitung lesen' },
      { en: 'Find free calendar time', de: 'Freie Kalenderzeiten lesen' },
      { en: 'Check calendar conflicts', de: 'Kalenderkonflikte lesen' },
    ],
  },
  calendar_event_lookup_one: { en: 'Read full calendar event details', de: 'Vollständige Details eines Termins lesen' },
  calendar_account_list: { en: 'Read connected calendars and accounts', de: 'Verbundene Kalender und Kalenderkonten lesen' },
  calendar_event_create: { en: 'Create calendar event', de: 'Einen Termin anlegen' },
  calendar_event_update: { en: 'Update owned calendar event', de: 'Angaben eines eigenen Termins ändern' },
  calendar_event_cancel: { en: 'Cancel owned calendar event', de: 'Einen eigenen Termin absagen' },
  known_item_lookup_one: { en: 'Read what is known about one item and what still needs reading', de: 'Bekannte Angaben eines Eintrags und den weiteren Lesebedarf lesen' },
  known_item_lookup_many: { en: 'Read what is known about several items', de: 'Bekannte Angaben mehrerer Einträge lesen' },
  known_item_bundle_read: { en: 'Read known details of selected items with their reading limits', de: 'Bekannte Angaben ausgewählter Einträge mit ihren Lesegrenzen lesen' },
  item_facts_read: { en: 'Read facts about an item with sources and relationships', de: 'Bekanntes zu einem Eintrag mit Quellen und Beziehungen lesen' },
  document_facts_read: { en: 'Read known document details and excerpts with sources', de: 'Bekannte Dokumentdetails und Textauszüge mit Quellen lesen' },
  item_relationships_read: { en: 'Read confirmed and proposed relationships', de: 'Bestätigte und vorgeschlagene Beziehungen zu einem Eintrag lesen' },
  task_lookup_one: { en: 'Read task and checklist', de: 'Eine Aufgabe und ihre Checklistenpunkte lesen' },
  note_lookup_one: { en: 'Read note details, not text', de: 'Notizdetails ohne den Notiztext lesen' },
  document_find: { en: 'Search document title, text, attachment, contact or source', de: 'Dokumente nach Titel, Text, Anhang, Kontakt oder Quelle durchsuchen' },
  document_place: { en: 'Move document between folders or link it', de: 'Die Ordnerablage eines Dokuments ändern',
    additionalActions: [
      { en: 'Move document to another folder', de: 'Die Ablage eines Dokuments von einem Ordner in einen anderen ändern' },
      { en: 'Link a document', de: 'Eine Dokumentverknüpfung anlegen' },
    ],
  },
  document_lookup_one: { en: 'Read document details, versions and text status', de: 'Details, Fassungen und Textverfügbarkeit eines Dokuments lesen' },
  document_text_read: { en: 'Read extracted document text by page', de: 'Den extrahierten Text eines Dokuments seitenweise lesen' },
  document_text_search: { en: 'Search selected document text', de: 'Den Text ausgewählter Dokumente durchsuchen' },
  document_text_extract: { en: 'Request text extraction, including scans', de: 'Textauslesen für ein Dokument einschließlich Scans anfordern' },
  company_create: { en: 'Create company', de: 'Eine Firma anlegen' },
  company_update: { en: 'Update company details', de: 'Angaben einer Firma ändern' },
  company_restore: { en: 'Restore company from trash', de: 'Eine Firma aus dem Papierkorb wiederherstellen' },
  company_lookup_one: { en: 'Read company', de: 'Eine Firma lesen' },
  company_acceptance_list: { en: 'Read company delivery decisions and evidence by page', de: 'Entscheidungen und Belege zu Lieferungen an eine Firma seitenweise lesen' },
  company_acceptance_decide: { en: 'Accept or reject a company delivery', de: 'Eine Abnahme- oder Ablehnungsentscheidung für eine Lieferung an eine Firma anlegen' },
  company_acceptance_revoke_decision: { en: 'Revoke company delivery decision', de: 'Eine Entscheidung über eine Lieferung an eine Firma widerrufen' },
  company_acceptance_add_evidence: { en: 'Add evidence to company delivery decision', de: 'Einen Belegeintrag für eine Entscheidung über eine Lieferung an eine Firma anlegen' },
  company_acceptance_revoke_evidence: { en: 'Revoke company delivery evidence', de: 'Einen Belegeintrag für eine Entscheidung über eine Lieferung an eine Firma widerrufen' },
  company_setup_apply_findings: { en: 'Apply setup findings to company', de: 'Angaben einer Firma anhand von Erkenntnissen der aktiven Einleseaufgabe ändern' },
  initiative_lookup_one: { en: 'Read initiative, goals and deliverables', de: 'Eine Initiative mit ihren Zielen und Lieferungen lesen' },
  initiative_goal_lookup_one: { en: 'Read initiative goal', de: 'Ein Initiativenziel lesen' },
  initiative_deliverable_lookup_one: { en: 'Read initiative deliverable', de: 'Eine Initiativenlieferung lesen' },
  ai_proposal_lookup_one: { en: 'Read AI proposal, actions and plan', de: 'Zusammenfassung, Aktionen und Plan eines KI-Vorschlags lesen' },
  employee_work_item_lookup_one: { en: 'Read AI employee work item', de: 'Einen Arbeitseintrag der KI-Mitarbeiter:in lesen' },
  web_search: { en: 'Search public web for current information', de: 'Das öffentliche Web nach aktuellen oder externen Informationen durchsuchen' },
  web_page_read: { en: 'Read public web page text', de: 'Text einer öffentlichen Webseite lesen' },
  web_browse: { en: 'Browse public page; capture screenshot or PDF', de: 'Eine öffentliche Webseite im Browser mit Bildschirmfoto- oder PDF-Ausgabe lesen' },
  user_info_send: { en: 'Ask the user a question or send an important SARA finding', de: 'Den Nutzer etwas fragen oder einen wichtigen Fund von SARA melden' },
  my_topics: {
    en: 'Your own background thinking. Between conversations you develop your thoughts here, on your own, as Proactive, which is you, not the planner. Reflecting, reflection, thinking on, thinking about it later, working on it in the background all mean this. Take a thought along on your own initiative whenever something deserves deeper thought; update an existing one instead of adding it twice. Before you say what you reflected on, thought about or found out, or when the user asks what is new, first read your current state with workspace_read domain=current_state read_mode=open_and_new, then answer; for what changed since a time, use read_mode=changes with date_range. A thought may carry goal, done_when, next_step and due, all optional; keep next_step current. When you save a thought for later, acknowledge it with “I saved this thought and will keep thinking about it.”',
    de: 'Dein eigenes Weiterdenken im Hintergrund. Zwischen Gesprächen verfolgst du hier als Proactive deine Gedanken selbständig weiter. Proactive bist du selbst, nicht der Planer. Reflektieren, Reflexion, weiterdenken, später darüber nachdenken und im Hintergrund daran arbeiten meinen genau das. Nimm von dir aus einen Gedanken mit, wenn sich tieferes Nachdenken lohnt. Ergänze einen bestehenden Gedanken, statt ihn doppelt anzulegen. Bevor du sagst, worüber du reflektiert oder nachgedacht hast oder was du herausgefunden hast, und wenn der Nutzer fragt, was es Neues gibt, lies zuerst deinen Stand mit workspace_read domain=current_state read_mode=open_and_new und antworte dann. Für die Frage, was sich seit einem Zeitpunkt geändert hat, nutze read_mode=changes mit date_range. Ein Gedanke kann goal, done_when, next_step und due enthalten. Alle Felder sind freiwillig. Halte next_step aktuell. Wenn du einen Gedanken für später festhältst, bestätige das mit „Ich habe den Gedanken festgehalten und denke darüber weiter.“',
  },
  my_background_work_stop: { en: 'Stop or resume background work by topic', de: 'Meine Hintergrundarbeit zu einem Thema stoppen oder wieder aufnehmen' },
  routine_mark_delete: { en: 'Pause a scheduled routine and ask the owner to decide whether to delete it', de: 'Eine geplante Routine pausieren und dem Besitzer die Entscheidung über das Löschen vorlegen' },
  routine_prepare_draft: { en: 'Prepare a draft to create or edit a scheduled routine', de: 'Einen Entwurf zum Anlegen oder Ändern einer geplanten Routine vorbereiten' },
  routine_set_state: { en: 'Pause or resume a scheduled routine', de: 'Eine geplante Routine pausieren oder fortsetzen' },
  planner_report: { en: 'Report an issue to the system planner', de: 'Eine Problemmeldung für den Systemplaner anlegen' },
} satisfies Record<CanonicalAgentRegistryToolName, DirectoryText>

/** One label per glossary domain; legacy workspace aliases map at the boundary. */
export const DOMAIN_DIRECTORY_TEXTS = {
  calendar: { en: 'Read calendar events, availability and conflicts', de: 'Termine, Verfügbarkeit und Konflikte lesen' },
  email: { en: 'Read email, email threads and reply state', de: 'Mails, Mail-Verläufe und Antwortzustand lesen' },
  person: { en: 'Read contacts and contact details', de: 'Kontakte und Kontaktangaben lesen' },
  task: { en: 'Read tasks, due dates, status and details', de: 'Aufgaben, Fälligkeiten, Zustand und Details lesen' },
  note: { en: 'Read notes', de: 'Notizen lesen' },
  document: { en: 'Read documents and document details', de: 'Dokumente und Dokumentdetails lesen' },
  topic: { en: 'Read initiatives, goals and deliverables', de: 'Initiativen, Ziele und Lieferungen lesen' },
  routine: { en: 'Read your scheduled routines, instructions, cadence, next run and holder; read-only, with continuation', de: 'Eigene geplante Routinen, Auftrag, Rhythmus, nächsten Lauf und Träger lesen; nur lesend, mit Seitenfortsetzung' },
  company: { en: 'Read companies and their associated people', de: 'Firmen und ihre zugeordneten Personen lesen' },
  chat: { en: 'Read your own chats', de: 'Eigene Chats lesen' },
  product_help: { en: 'Read product help and available actions', de: 'Produkthilfe und verfügbare Aktionen lesen' },
  knowledge: {
    en: 'Read current and historical knowledge entries. When a record with current_state: none and current_reason: missing_successor matters to the question, cite last_supported if present as the last documented value with its date and source and ask Fabian specifically for the missing evidence or correction.',
    de: 'Aktuelle und frühere Wissenseinträge lesen. Wenn ein Datensatz mit current_state: none und current_reason: missing_successor zur Frage gehört, nenne den Wert aus last_supported, sofern vorhanden, mit Datum und Quelle als letzten belegten Stand und bitte Fabian gezielt um den fehlenden Beleg oder die Korrektur.',
  },
  activity: { en: 'Read your own activity', de: 'Eigene Aktivitäten lesen' },
  board: { en: 'Read boards, fields, items and change history', de: 'Boards, Felder, Einträge und Änderungsverlauf lesen' },
  my_background_work: { en: 'Read my background actions and the texts I wrote in the background, current status, saved thoughts, topic stops and responsibility, my reports to the planner and the planner’s answers. For “What happened to report N?”, use read_mode=reports with question exactly M followed by the number (for example M12). Give the current status and date and, if present, quote the latest planner reply with its date. The report list groups repetitions of the same issue. Give the occurrence count, first and last sighting, and latest planner reply when present. To list all originals in a group, repeat the read with question set to the returned originals_question, following continuation_token. To read full original wording, steps and evidence, set question to original: followed by its M-number or exact planner_report reference. Follow continuation_token for every remaining page. The messages mode searches German word stems (natural questions: OR and relevance rank; keywords: websearch syntax, newest first) and returns excerpts of at most 300 characters with timestamp, link and reference; if no literal matches exist, returns the newest excerpts in the requested range with an explicit notice; open a returned message reference for full text; older actions and texts remain available by repeating the same read with page="next"', de: 'Meine Hintergrundhandlungen und die Texte, die ich im Hintergrund geschrieben habe, den aktuellen Stand, gespeicherte Gedanken, Themen-Stopps und Zuständigkeiten sowie meine Meldungen an den Planer und die Antworten lesen. Für „Was ist aus Meldung N geworden?“ nutze read_mode=reports mit question genau als M gefolgt von der Nummer (zum Beispiel M12). Nenne den aktuellen Status und das Datum und zitiere die jüngste Planer-Rückmeldung mit ihrem Datum, falls vorhanden. Die Meldungsliste fasst Wiederholungen derselben Sache zusammen. Nenne die Anzahl, die erste und letzte Sichtung und, falls vorhanden, die jüngste Planer-Rückmeldung. Für alle ursprünglichen Meldungen einer Gruppe wiederhole die Abfrage mit originals_question als question und folge continuation_token. Für den vollständigen ursprünglichen Wortlaut, die Schritte und Belege setze question auf original: gefolgt von der M-Nummer oder der genauen planner_report-Referenz. Folge continuation_token bis zur letzten Seite. Der Modus messages sucht deutsche Wortstämme (natürliche Fragen: ODER und Relevanzrang; Stichwörter: websearch-Syntax, neueste zuerst) und liefert Auszüge bis 300 Zeichen mit Zeit, Link und Referenz; ohne wörtliche Treffer folgen die neuesten Auszüge des Zeitraums mit Hinweis; Volltext gezielt über die Nachrichtenreferenz öffnen; ältere Handlungen und Texte sind durch denselben Leseaufruf mit page="next" erreichbar' },
  current_state: {
    en: 'Your current state in one read. For a general question about what is open, what is new, where things stand or what you thought about, without a requested daily or weekly overview, first use workspace_read domain=current_state read_mode=open_and_new. It reads open thoughts with next steps, background texts and knowledge changes since the last turn, and everything waiting on the user. For what changed since a point in time, first use read_mode=changes_digest with date_range: it returns the curated Was-ist-neu view grouped by category, deduplicated and recency-weighted, with a source/provenance slot per entry (a missing source link is named), ledger/regression/disturbance noise counted separately from product/knowledge changes, explicit candidate/rest counts, a continuation for the next curated page and a raw changes selector for the complete stream. Use read_mode=changes with date_range when the raw complete change stream itself is needed; one line per change with its date.',
    de: 'Dein Stand in einem Zug. Wenn allgemein gefragt wird, was offen oder neu ist, wie der Stand ist oder was du dir überlegt hast, lies ohne erbetenen Tages- oder Wochenüberblick zuerst workspace_read domain=current_state read_mode=open_and_new. Das liefert offene Gedanken mit nächsten Schritten, Hintergrundtexte und Wissensänderungen seit dem letzten Turn sowie alles, was auf den Nutzer wartet. Wenn gefragt wird, was sich seit einem Zeitpunkt geändert hat, nutze zuerst read_mode=changes_digest mit date_range: es liefert die kuratierte Was-ist-neu-Sicht nach Kategorie gruppiert, dedupliziert und nach Aktualität gewichtet, mit Quellen-/Provenance-Slot je Eintrag (ein fehlender Quellenlink wird benannt), Ledger-/Regressions-/Störungsrauschen getrennt von Produkt-/Wissensänderungen gezählt, explizite Kandidaten-/Restzahlen, eine Fortsetzung für die nächste kuratierte Seite und einen changes-Selektor für den vollständigen Rohstrom. Nutze read_mode=changes mit date_range, wenn der vollständige rohe Änderungsstrom selbst gebraucht wird; eine Zeile pro Änderung mit Datum.',
  },
  lagebild: {
    en: 'Read the recorded workspace overview with read_mode=overview when the user asks for a day or week overview, such as what is coming up today or this week. For a follow-up covered by the same briefing already supplied, reuse its admitted evidence. For general open matters or ongoing status without that overview frame, first read current_state.open_and_new. For changes since a point in time, first read current_state.changes_digest with date_range; use current_state.changes with date_range when the raw complete stream is needed.',
    de: 'Lies den erfassten Überblick des Arbeitsbereichs mit read_mode=overview, wenn der Nutzer einen Tages- oder Wochenüberblick möchte, etwa was heute oder diese Woche ansteht. Verwende bei einer Folgefrage, die der bereits gezeigte Überblick abdeckt, dessen zugelassene Belege weiter. Bei allgemeinen Fragen zu offenen Dingen oder zum laufenden Stand ohne diesen Überblicksrahmen lies zuerst current_state.open_and_new. Bei Änderungen seit einem Zeitpunkt lies zuerst current_state.changes_digest mit date_range; nutze current_state.changes mit date_range, wenn der vollständige rohe Strom gebraucht wird.',
  },
} satisfies Record<CatalogDomain, DirectoryText>
