import { chatFileAccessPredicate } from '../../db/repositories/asset'
import { sql, type RawBuilder } from 'kysely'
import { artifactRenderBackingExclusionPredicate } from '../../artifacts/assetBackingScope'
import { artifactSourceTextSearchPredicate } from '../../artifacts/artifactSourceText'
import { mailboxReadSourcePredicate } from '../MailboxReadAccess'
import type { DocumentReadSelector, DocumentWorkspaceReadInput } from './DocumentReadAdapter'
import { mailAttachmentAssetAccessPredicate, type PreparedObjectMailboxAccess } from '../prepared-metadata/PreparedObjectReadService'

function readableMail(access: PreparedObjectMailboxAccess): RawBuilder<boolean> {
  if (!access.mailboxOwnerUserId) return sql<boolean>`false`
  return sql<boolean>`m.tenant_id = ${access.tenantId}::uuid AND m.deleted_at IS NULL
    AND ${mailboxReadSourcePredicate({ tenantId: 'm.tenant_id', ownerUserId: 'm.user_id',
      sourceAccountId: 'm.source_account_id' }, access.mailboxOwnerUserId, access.allowReadGrants)}`
}

/** The same literal, case-insensitive match as strpos(lower(text), lower(words)) > 0, in the form the trigram index on
 * lower(text_plain) answers. Otherwise every stored text is read for each search. */
function containsText(text: RawBuilder<unknown>, words: string): RawBuilder<boolean> {
  return sql<boolean>`lower(${text}) LIKE '%' || replace(replace(replace(lower(${words}::text), '\\', '\\\\'), '%', '\\%'), '_', '\\_') || '%'`
}

/** Resolve lineage by indexed asset links before visiting or authorizing parent messages. */
export function parentMailIds(access: PreparedObjectMailboxAccess) {
  return sql`SELECT attachment.email_message_id AS id FROM public.email_attachment attachment
      WHERE attachment.tenant_id = ${access.tenantId}::uuid AND attachment.asset_id = a.id AND attachment.deleted_at IS NULL
    UNION SELECT link.entity_id FROM public.asset_entity_links link WHERE link.asset_id = a.id AND link.entity_type = 'email_message'
    UNION SELECT source.source_parent_id FROM public.asset_sources source WHERE source.asset_id = a.id AND source.source_parent_type = 'email_message'
    UNION SELECT attachment.email_message_id FROM public.asset_sources source JOIN public.email_attachment attachment
      ON attachment.id = source.source_parent_id AND attachment.tenant_id = ${access.tenantId}::uuid AND attachment.deleted_at IS NULL
      WHERE source.asset_id = a.id AND source.source_parent_type = 'email_attachment'
    UNION SELECT message.id FROM public.asset_entity_links link JOIN public.email_message message
      ON message.thread_id = link.entity_id AND message.tenant_id = ${access.tenantId}::uuid
      WHERE link.asset_id = a.id AND link.entity_type = 'email_thread'
    UNION SELECT message.id FROM public.asset_sources source JOIN public.email_message message
      ON message.thread_id = source.source_parent_id AND message.tenant_id = ${access.tenantId}::uuid
      WHERE source.asset_id = a.id AND source.source_parent_type = 'email_thread'`
}

export function documentParentMailPredicate(access: PreparedObjectMailboxAccess): RawBuilder<boolean> {
  return sql<boolean>`${readableMail(access)} AND m.id IN (${parentMailIds(access)})`
}

export function documentParentMailColumn(access: PreparedObjectMailboxAccess): RawBuilder<unknown> {
  return sql`, COALESCE((WITH parent_ids AS MATERIALIZED (${parentMailIds(access)})
    SELECT jsonb_agg(jsonb_build_object(
      'ref', 'email_message:' || m.id::text, 'thread_ref', CASE WHEN m.thread_id IS NULL THEN NULL ELSE 'email_thread:' || m.thread_id::text END,
      'subject', m.subject, 'received_at', m.received_at, 'sent_at', m.sent_at,
      'from', m.from_addr, 'from_email', m.from_email_norm, 'from_name', m.from_name
    ) ORDER BY COALESCE(m.received_at, m.sent_at) DESC, m.id DESC)
    FROM parent_ids JOIN public.email_message m ON m.id = parent_ids.id WHERE ${readableMail(access)}), '[]'::jsonb) AS parent_mails`
}

function datePredicate(input: DocumentWorkspaceReadInput, date: RawBuilder<unknown>) {
  const clauses: RawBuilder<unknown>[] = []
  if (input.dateRange?.from) clauses.push(sql`${date} >= ${input.dateRange.from}::timestamptz`)
  if (input.dateRange?.to) clauses.push(sql`${date} <= ${input.dateRange.to}::timestamptz`)
  return clauses.length ? sql<boolean>`(${sql.join(clauses, sql` AND `)})` : sql<boolean>`true`
}

function contactIdentity(selector: Extract<DocumentReadSelector, { selector_type: 'contact' }>) {
  // Identifiers constrain each other when supplied together; no bounded contact prefetch.
  const clauses: RawBuilder<unknown>[] = []
  if (selector.contact_id) clauses.push(sql`c.id = ${selector.contact_id}::uuid`)
  if (selector.name) clauses.push(sql`strpos(lower(concat_ws(' ', c.first_name, c.last_name)), lower(${selector.name.trim()})) > 0`)
  if (selector.email_address) clauses.push(sql`EXISTS (SELECT 1 FROM (${contactEmails()}) contact_email
    WHERE lower(contact_email.value) = lower(${selector.email_address.trim()}))`)
  return clauses.length ? sql<boolean>`(${sql.join(clauses, sql` AND `)})` : sql<boolean>`false`
}

/** Canonical contact JSON and current employment addresses, without a prefetch ceiling. */
function contactEmails() {
  return sql`SELECT c.contacts->>'email' AS value
    UNION ALL SELECT c.contacts->>'work_email'
    UNION ALL SELECT c.contacts->>'personal_email'
    UNION ALL SELECT cc.email FROM public.contact_company cc
      WHERE cc.tenant_id = c.tenant_id AND cc.contact_id = c.id AND cc.is_current = true
    UNION ALL SELECT CASE jsonb_typeof(item)
      WHEN 'string' THEN item #>> '{}'
      WHEN 'object' THEN COALESCE(item->>'value', item->>'email') ELSE NULL END
      FROM jsonb_array_elements(CASE WHEN jsonb_typeof(c.contacts->'emails') = 'array'
        THEN c.contacts->'emails' ELSE '[]'::jsonb END) item`
}

/** A selector resolves a candidate set first; asset privacy is applied only to that set. */
export function documentCandidateQuery(
  input: DocumentWorkspaceReadInput,
  access: PreparedObjectMailboxAccess,
  textPopulation: 'hits' | 'gaps' = 'hits'
): RawBuilder<unknown> | null {
  if (input.dataQuery) {
    const query = input.dataQuery
    if (!query.mimeTypes && query.title === undefined && !query.createdAt?.length && query.text === undefined) return null
    const clauses: RawBuilder<unknown>[] = [sql`a.tenant_id = ${input.tenantId}::uuid`]
    if (query.mimeTypes) clauses.push(sql`lower(a.mime) = ANY(${query.mimeTypes}::text[])`)
    if (query.title !== undefined) clauses.push(sql`strpos(lower(COALESCE(a.title, '')), lower(${query.title})) > 0`)
    for (const bound of query.createdAt ?? []) {
      switch (bound.comparison) {
        case 'eq': clauses.push(sql`a.created_at = ${bound.value}::timestamptz`); break
        case 'ne': clauses.push(sql`a.created_at <> ${bound.value}::timestamptz`); break
        case 'gte': clauses.push(sql`a.created_at >= ${bound.value}::timestamptz`); break
        case 'gt': clauses.push(sql`a.created_at > ${bound.value}::timestamptz`); break
        case 'lte': clauses.push(sql`a.created_at <= ${bound.value}::timestamptz`); break
        case 'lt': clauses.push(sql`a.created_at < ${bound.value}::timestamptz`); break
      }
    }
    // Resolve hits before live authorization. Empty current texts are a separate, lazily
    // authorized gap population in the existing gateway, never positive content matches.
    if (query.text !== undefined) clauses.push(textPopulation === 'gaps'
      ? sql`COALESCE(text.text_plain, '') = ''`
      : sql`COALESCE(text.text_plain, '') <> '' AND ${containsText(sql`text.text_plain`, query.text)}`)
    return sql`SELECT a.id AS asset_id FROM public.assets a
      LEFT JOIN public.asset_versions version ON version.asset_id = a.id
        AND version.version_number = a.current_version AND version.deleted_at IS NULL
      LEFT JOIN public.asset_text text ON text.asset_version_id = version.id
      WHERE ${sql.join(clauses, sql` AND `)}`
  }
  const selectors = input.selectors ?? []
  if (!selectors.length) {
    if (!input.dateRange?.from && !input.dateRange?.to) return null
    return sql`SELECT a.id AS asset_id FROM public.assets a
      WHERE a.tenant_id = ${input.tenantId}::uuid AND ${datePredicate(input, sql`a.created_at`)}`
  }
  const selections = selectors.map(selector => {
    if (selector.selector_type === 'filename_or_title') {
      return sql`SELECT a.id AS asset_id FROM public.assets a WHERE a.tenant_id = ${input.tenantId}::uuid
        AND (strpos(lower(a.original_filename), lower(${selector.text.trim()})) > 0
          OR strpos(lower(COALESCE(a.title, '')), lower(${selector.text.trim()})) > 0)
        AND ${datePredicate(input, sql`a.created_at`)}`
    }
    if (selector.selector_type === 'text_contains') {
      return sql`SELECT a.id AS asset_id FROM public.asset_text text
        JOIN public.asset_versions version ON version.id = text.asset_version_id AND version.deleted_at IS NULL
        JOIN public.assets a ON a.id = version.asset_id AND a.current_version = version.version_number
        WHERE a.tenant_id = ${input.tenantId}::uuid
          AND ${containsText(sql`text.text_plain`, selector.text.trim())}
          AND ${datePredicate(input, sql`a.created_at`)}
        UNION SELECT a.id AS asset_id FROM public.artifact_output output
          JOIN public.asset_versions version ON version.id = output.asset_version_id AND version.deleted_at IS NULL
          JOIN public.assets a ON a.id = version.asset_id AND a.current_version = version.version_number
          JOIN public.artifact_revision revision ON revision.id = output.revision_id AND revision.tenant_id = output.tenant_id
          JOIN public.artifact_instance instance ON instance.id = revision.artifact_id AND instance.tenant_id = revision.tenant_id
          WHERE output.tenant_id = ${input.tenantId}::uuid AND a.tenant_id = ${input.tenantId}::uuid
            AND output.role = 'primary' AND output.state = 'ready'
            AND instance.owner_user_id = ${input.userId}::uuid AND a.owner_id = ${input.userId}::uuid
            AND instance.deleted_at IS NULL AND a.deleted_at IS NULL AND a.no_ai_usage = false
            AND ${artifactSourceTextSearchPredicate(sql`revision.source_manifest`, selector.text)}
            AND ${datePredicate(input, sql`a.created_at`)}`
    }
    const companies = selector.selector_type === 'company'
      ? sql`SELECT co.id FROM public.company co WHERE co.tenant_id = ${input.tenantId}::uuid
          AND co.deleted_at IS NULL AND ${selector.company_id ? sql`co.id = ${selector.company_id}::uuid`
            : sql`strpos(lower(co.name), lower(${selector.name?.trim() ?? ''})) > 0`}`
      : sql`SELECT NULL::uuid AS id WHERE false`
    const contacts = selector.selector_type === 'contact'
      ? sql`SELECT c.* FROM public.contact c WHERE c.tenant_id = ${input.tenantId}::uuid AND ${contactIdentity(selector)}`
      : selector.selector_type === 'company'
        ? sql`SELECT DISTINCT c.* FROM public.contact c JOIN public.contact_company cc
            ON cc.contact_id = c.id AND cc.tenant_id = c.tenant_id AND cc.is_current = true
            WHERE c.tenant_id = ${input.tenantId}::uuid AND cc.company_id IN (SELECT id FROM selected_companies)`
        : sql`SELECT c.* FROM public.contact c WHERE false`
    const directAddress = selector.selector_type === 'contact' && selector.email_address && !selector.contact_id && !selector.name
      ? sql`UNION SELECT lower(${selector.email_address.trim()})` : sql``
    const messagePredicate = selector.selector_type === 'email_message'
      ? sql`m.id = ${selector.message_id}::uuid`
      : selector.selector_type === 'email_thread'
        ? sql`m.thread_id = ${selector.thread_id}::uuid`
        : sql`(m.id IN (SELECT ecl.email_message_id FROM public.email_contact_link ecl
              JOIN selected_contacts c ON c.id = ecl.contact_id WHERE ecl.tenant_id = ${input.tenantId}::uuid)
            OR m.from_email_norm IN (SELECT value FROM selected_addresses)
            OR EXISTS (SELECT 1 FROM selected_addresses address WHERE
              m.to_emails_norm ? address.value OR m.cc_emails_norm ? address.value OR m.bcc_emails_norm ? address.value))`
    const directLinks = !input.dateRange?.from && !input.dateRange?.to
      ? sql`UNION SELECT link.asset_id FROM public.asset_entity_links link
          WHERE (link.entity_type IN ('contact','person','crm_contact') AND link.entity_id IN (SELECT id FROM selected_contacts))
            OR (link.entity_type = 'company' AND link.entity_id IN (SELECT id FROM selected_companies))`
      : sql``
    return sql`WITH selected_companies AS MATERIALIZED (${companies}), selected_contacts AS MATERIALIZED (${contacts}),
      selected_addresses AS MATERIALIZED (
        SELECT DISTINCT lower(address.value) AS value FROM selected_contacts c
        CROSS JOIN LATERAL (${contactEmails()}) address WHERE address.value IS NOT NULL ${directAddress}
      ), selected_messages AS MATERIALIZED (
        SELECT m.id, m.thread_id FROM public.email_message m WHERE m.tenant_id = ${input.tenantId}::uuid
          AND ${messagePredicate} AND ${datePredicate(input, sql`COALESCE(m.received_at, m.sent_at)`)}
          AND ${readableMail(access)}
      )
      SELECT attachment.asset_id FROM selected_messages message JOIN public.email_attachment attachment
        ON attachment.email_message_id = message.id AND attachment.tenant_id = ${input.tenantId}::uuid
        AND attachment.deleted_at IS NULL AND attachment.asset_id IS NOT NULL
      UNION SELECT link.asset_id FROM selected_messages message JOIN public.asset_entity_links link
        ON (link.entity_type = 'email_message' AND link.entity_id = message.id)
          OR (link.entity_type = 'email_thread' AND link.entity_id = message.thread_id)
      UNION SELECT source.asset_id FROM selected_messages message JOIN public.asset_sources source
        ON (source.source_parent_type = 'email_message' AND source.source_parent_id = message.id)
          OR (source.source_parent_type = 'email_thread' AND source.source_parent_id = message.thread_id)
      UNION SELECT source.asset_id FROM selected_messages message JOIN public.email_attachment attachment
        ON attachment.email_message_id = message.id AND attachment.tenant_id = ${input.tenantId}::uuid AND attachment.deleted_at IS NULL
        JOIN public.asset_sources source ON source.source_parent_type = 'email_attachment' AND source.source_parent_id = attachment.id
      ${directLinks}`
  })
  return sql`SELECT DISTINCT asset_id FROM (${sql.join(selections.map(query => sql`(${query})`), sql` UNION ALL `)}) selected_assets`
}

export function documentSelectorPredicate(input: DocumentWorkspaceReadInput, access: PreparedObjectMailboxAccess): RawBuilder<boolean> {
  const candidates = documentCandidateQuery(input, access)
  return candidates ? sql<boolean>`a.id IN (${candidates})` : sql<boolean>`true`
}

/** Indexed byte identities and checksum-free text identities share the same authority checks. */
export function documentCopiesForPageQuery(access: PreparedObjectMailboxAccess, assetIds: string[]) {
  const key = (version: string, text: string) => sql`COALESCE('binary:' || NULLIF(${sql.ref(`${version}.checksum`)}, ''),
    CASE WHEN ${sql.ref(`${text}.text_plain`)} <> '' THEN 'text:' || COALESCE(NULLIF(${sql.ref(`${text}.content_hash`)}, ''), md5(${sql.ref(`${text}.text_plain`)})) END)`
  return sql<{asset_id: string; copies: {count: number; basis: string; group_ref: string}}>`
    WITH originals AS MATERIALIZED (
      SELECT a.id AS asset_id, version.checksum, ${key('version', 'text')} AS identity,
        CASE WHEN NULLIF(version.checksum, '') IS NOT NULL THEN 'identical_file_bytes' ELSE 'identical_stored_extracted_text' END AS basis
      FROM public.assets a JOIN public.asset_versions version ON version.asset_id = a.id
        AND version.version_number = a.current_version AND version.deleted_at IS NULL
      LEFT JOIN public.asset_text text ON text.asset_version_id = version.id
      WHERE a.tenant_id = ${access.tenantId}::uuid AND a.id = ANY(${assetIds}::uuid[])
    ), matching_versions AS MATERIALIZED (
      SELECT version.asset_id, version.version_number, 'binary:' || version.checksum AS identity
      FROM public.asset_versions version
      WHERE version.deleted_at IS NULL AND version.checksum IS NOT NULL
        AND version.checksum IN (SELECT checksum FROM originals WHERE NULLIF(checksum, '') IS NOT NULL)
      UNION ALL
      -- Most versions have no checksum. Start from the texts of this page through the index on content_identity,
      -- the stored form of the same text key, so no other version is read. The key is computed before the join:
      -- under row security the index takes no condition that calls substr.
      SELECT version.asset_id, version.version_number, wanted.identity
      FROM (SELECT identity, substr(identity, length('text:') + 1) AS content FROM (
        SELECT identity FROM originals WHERE NULLIF(checksum, '') IS NULL AND identity IS NOT NULL GROUP BY identity
      ) listed OFFSET 0) wanted
      JOIN public.asset_text text ON text.content_identity = wanted.content
      JOIN public.asset_versions version ON version.id = text.asset_version_id
      WHERE version.deleted_at IS NULL AND (version.checksum IS NULL OR version.checksum = '')
    ), readable_counts AS (
      SELECT candidate.identity, count(*)::int AS copies FROM matching_versions candidate
      JOIN public.assets copy ON copy.id = candidate.asset_id AND copy.current_version = candidate.version_number
      WHERE copy.tenant_id = ${access.tenantId}::uuid AND copy.deleted_at IS NULL
        AND copy.status <> 'deleted' AND copy.no_ai_usage = FALSE
        AND ${artifactRenderBackingExclusionPredicate('copy.id', access.mailboxOwnerUserId)}
        AND ${chatFileAccessPredicate('copy', access.tenantId, access.mailboxOwnerUserId)}
        AND ${mailAttachmentAssetAccessPredicate({tenantId: 'copy.tenant_id', assetId: 'copy.id'}, access)}
      GROUP BY candidate.identity
    ) SELECT originals.asset_id, CASE WHEN originals.identity IS NULL
      THEN jsonb_build_object('count', 1, 'basis', 'identity_not_verified', 'group_ref', 'asset:' || originals.asset_id::text)
      ELSE jsonb_build_object('count', counts.copies, 'basis', originals.basis, 'group_ref', originals.identity) END AS copies
    FROM originals LEFT JOIN readable_counts counts ON counts.identity = originals.identity`
}

/** Count every currently readable copy; physical records and refs remain individually pageable. */
export function documentCopiesColumn(access: PreparedObjectMailboxAccess): RawBuilder<unknown> {
  // Checksums establish byte identity. When unavailable, equality is of the stored extraction
  // only; partial extractions are not evidence that the original files have equal full content.
  const originalKey = sql`COALESCE('binary:' || NULLIF(original_version.checksum, ''),
    CASE WHEN original_text.text_plain <> '' THEN 'text:' || COALESCE(NULLIF(original_text.content_hash, ''), md5(original_text.text_plain)) END)`
  return sql`, COALESCE((SELECT jsonb_build_object(
      'count', (WITH matching_versions AS MATERIALIZED (
          SELECT copy_version.asset_id, copy_version.version_number FROM public.asset_versions copy_version
          JOIN public.assets copy_candidate
            ON copy_candidate.id = copy_version.asset_id
           AND copy_candidate.current_version = copy_version.version_number
          WHERE copy_candidate.tenant_id = a.tenant_id
            AND copy_version.deleted_at IS NULL AND copy_version.checksum IS NOT NULL
            AND NULLIF(original_version.checksum, '') IS NOT NULL
            AND copy_version.checksum = original_version.checksum
          UNION ALL
          SELECT copy_version.asset_id, copy_version.version_number FROM public.asset_versions copy_version
          JOIN public.assets copy_candidate
            ON copy_candidate.id = copy_version.asset_id
           AND copy_candidate.current_version = copy_version.version_number
          LEFT JOIN public.asset_text copy_text ON copy_text.asset_version_id = copy_version.id
          WHERE copy_candidate.tenant_id = a.tenant_id
            AND copy_version.deleted_at IS NULL
            AND NULLIF(original_version.checksum, '') IS NULL
            AND (copy_version.checksum IS NULL OR copy_version.checksum = '')
            AND copy_text.content_identity = original_text.content_identity
        ) SELECT count(*)::int FROM matching_versions candidate JOIN public.assets copy
          ON copy.id = candidate.asset_id AND copy.current_version = candidate.version_number
        WHERE copy.tenant_id = a.tenant_id AND copy.deleted_at IS NULL
          AND copy.status <> 'deleted' AND copy.no_ai_usage = FALSE
        AND ${artifactRenderBackingExclusionPredicate('copy.id', access.mailboxOwnerUserId)}
        AND ${chatFileAccessPredicate('copy', access.tenantId, access.mailboxOwnerUserId)}
          AND ${mailAttachmentAssetAccessPredicate({ tenantId: 'copy.tenant_id', assetId: 'copy.id' }, access)}),
      'basis', CASE WHEN NULLIF(original_version.checksum, '') IS NOT NULL THEN 'identical_file_bytes' ELSE 'identical_stored_extracted_text' END,
      'group_ref', ${originalKey}
    ) FROM public.asset_versions original_version
    LEFT JOIN public.asset_text original_text ON original_text.asset_version_id = original_version.id
    WHERE original_version.asset_id = a.id AND original_version.version_number = a.current_version
      AND original_version.deleted_at IS NULL AND ${originalKey} IS NOT NULL),
    jsonb_build_object('count', 1, 'basis', 'identity_not_verified', 'group_ref', 'asset:' || a.id::text)) AS copies`
}
