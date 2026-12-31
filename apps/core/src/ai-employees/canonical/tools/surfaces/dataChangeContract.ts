// The one contract of data.change. Every rule stands once, beside the fields it is about. The two deliveries differ
// only in how a record is named: a run without a chat names issued handles, the chat the signs its reads print.
type Naming = { reference: string; ids: string; sign: string }

const contract = ({ reference, ids, sign }: Naming) => `Operation data.change creates or changes ONE record of SARA: execute(operation="data.change", arguments={entity, reference?, fields}). Beside fields, field_provenance goes only with a contact or contact_company, and evidence only with a contact. Leave both out for any other record.
entity = task, contact, contact_company (the role of a contact at a company), company, initiative (project), note or custom_entity_record. ${reference}
Never type IDs, hashes or versions: the server resolves them and ${ids}
fields = only what the user asked for, or what standing evidence-based contact filling allows. A field not listed for its entity is refused with the whole call. Dates YYYY-MM-DD or UTC ISO. Never for mail, invitations, external systems or deleting.
Deleting: load task_delete or crm_contact_trash. No action deletes a company, project or note. The user does that in the app. Say so, do not search for one.
The receipt names the stored values, old and new, and if a call needed several steps, which fields were saved and which were not. No read is needed to check it. In the answer give names, values and state in the reply language, never references, raw status values or the operation name.

Fields
- task: title, description, due_date, priority, status, board_id, assignee_user_profile_id (null = nobody; a new task without this field goes to the user). Only when creating: initiative_id, contact_id, company_id, parent_task_id, assigned_agent_id. A new task gets no status or priority unless the user states them.
- contact: first_name, last_name, title_before, title_after, email, phone, linkedin_url, gender (male|female|non-binary|other|unknown), preferred_language (de|en|fr|es|it|unknown), postal_addresses [{value_raw, line_1?, postal_code?, locality?, country_code?}], source_urls (returned by a source tool this turn), notes, company_id or company_record {name, website?, uid?}, role_title. Only when creating: nickname, tags.
  - role_title only together with company_id or company_record. A role without a company cannot be stored: leave it out, save the rest and say so.
  - Replacing a filled field needs replace_quote, the literal words of the current user message that ask for it. Filling an empty field does not, nor does any change of a task, company or note.
  - A further phone or email beside the main one: fields {add_channel: {type: phone|email, value}} and nothing else in the call.
  - From a mail you read: salutation (du|Sie), address, role, company with evidence {mail_id, excerpt, proof}. salutation rests on actual correspondence only.
  - notes hold only literal text the user wrote for them, no research, sources or summaries. Titles never go into names.
  - Fill missing fields of a contact that exists, never create it again.
- contact_company, reference = the contact: company_id, role_title, department, is_primary.
- company: name, website, domain, industry, size, vat_id, services, contact_id. An exact match returns the existing company, an ambiguous one is refused.
- initiative: name, definition. Only when changing: status (active|paused|completed|archived), start_date, target_date, end_date, hat_id, notes, priority, risk_level. archived needs replace_quote too; active takes the project back.
- note: title, initial_markdown. When changing: title (new title) and markdown (added below).
- custom_entity_record: first list the record types and read schema and record with the board reader. entity_type_id and title when creating, then <field key>. Use exact keys, option names and ${sign} for relations, never invented ones. Number fields take localized text with their unit ('7.500 Euro', '15 Prozent'); locale and numeric_unit (default EUR) decide, percent is 0..100. Phone fields are text.

Sources, only for a contact
company_id, company_record, role_title, department, gender and preferred_language need field_provenance[field]={source_ref, quote_or_reason} in the original language. source_ref = a source you read, or "current_owner_statement" with the exact literal quote from the current user message. A request to enrich is no evidence, nor are names, titles, nationality or invoice templates for gender, language or role. A reason says what the source supports and is no quote. Fill from the sources you read what they support, keep known values, and name for each field left empty the evidence that is missing. Provenance grants no permission; without it a field counts as no_source.
Ending a company link or choosing another main company: crm_contact_update with company_link. The status of several tasks at once: task_status_move.`

export const DATA_CHANGE_EXECUTE_DESCRIPTION = contract({
  reference: 'reference = the issued record handle or exact unambiguous name from a read; omit it to create.',
  ids: 'holds the read version. Fetch a task\'s current version before a change; foreign keys and source_ref also use issued handles, and read the source/record if no handle was returned.',
  sign: 'issued handles',
})

/** The same contract for the chat, where a read names its records by the numbers of their headings. */
export const DATA_CHANGE_CHAT_CONTRACT = contract({
  reference: 'reference = the record as this chat showed it: the number of its heading with the brackets, e.g. "[12]", its sign, e.g. "Contact 1", or in the turn that read it its exact unambiguous name; omit it to create.',
  ids: 'holds the read version; every field ending in _id and source_ref take such a number too. Read a source and a custom_entity_record first in this turn, any other record when this chat has not shown it.',
  sign: 'heading numbers',
})
