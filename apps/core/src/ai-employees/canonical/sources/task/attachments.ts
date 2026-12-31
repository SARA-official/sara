import { chatFileAccessPredicate } from '../../../../db/repositories/asset'
import { escapeXml } from '../shared/xml'
import type { Kysely } from 'kysely'

import type { Database } from '../../../../config/database'

/**
 * The files attached to a Task, as an AI employee working that Task sees them.
 *
 * "Attached" is the DAM's own link (`asset_entity_links`, `entity_type = 'task'`) — what the Task
 * drawer's "Anhänge" section lists and writes. Each file is named with its asset id, so a tool
 * that takes an `asset_id` (`audio_presentation_create`, the document readers) can be called
 * without the person pasting an id into the Task text.
 *
 * Read rights are those of the person the run acts for, never the employee's own:
 * - no acting person → nothing is listed, and the block says so;
 * - a Work capture file is private to its owner and is never linked to a Task; one shared at a
 *   handover is for the human recipient only (`can_read_work_capture_attachment_v1` refuses a
 *   Task with an assigned employee) — both are left out here by `work_capture_id IS NULL`;
 * - a mail attachment follows the mailbox rules of the mail tools: it is counted, not described;
 * - a chat file follows the visibility of the conversations that contain it;
 * - everything else linked to the Task is a workspace file the acting person can open in the DAM.
 *
 * `readable` says whether SARA may read the content: AI use is not switched off for the file and
 * its current version is stored. `owned_by_acting_person` matters for tools that only work on the
 * person's own files (`audio_presentation_create` reads a recording for its owner only).
 */
export interface CanonicalAgentTaskAttachment {
  asset_id: string
  filename: string
  title: string | null
  mime: string | null
  size_bytes: number | null
  readable: boolean
  /** Why `readable` is false; `null` when it is true. */
  not_readable_reason: 'ai_use_switched_off' | 'not_stored' | null
  owned_by_acting_person: boolean
  created_at: string | null
}

export interface CanonicalAgentTaskAttachments {
  /** `no_acting_person`: the run acts for nobody, so no file may be shown to it. */
  state: 'listed' | 'no_acting_person'
  items: CanonicalAgentTaskAttachment[]
  /** Files linked to the Task in total (listed + beyond the page + mail attachments). */
  total: number
  /** Linked mail attachments, not described here: the mail tools decide who may read them. */
  mail_attachments_not_listed: number
  /** True when more files are linked than `items` holds. */
  has_more: boolean
}

/** One Task rarely carries more; a longer list is stated (`has_more`, `total`), never cut silently. */
export const TASK_ATTACHMENT_CONTEXT_LIMIT = 50

const STORED_VERSION_STATUSES = new Set(['uploaded', 'processing', 'ready'])

function toIso(value: unknown): string | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString()
  return typeof value === 'string' && value.length > 0 ? value : null
}

function toSize(value: unknown): number | null {
  const size = typeof value === 'string' ? Number(value) : value
  return typeof size === 'number' && Number.isFinite(size) && size >= 0 ? size : null
}

export async function loadTaskAttachments(
  db: Kysely<Database>,
  input: { tenantId: string; taskId: string; actingUserId: string | null }
): Promise<CanonicalAgentTaskAttachments> {
  if (!input.actingUserId) {
    return {
      state: 'no_acting_person',
      items: [],
      total: 0,
      mail_attachments_not_listed: 0,
      has_more: false,
    }
  }
  const rows = (await (db as any)
    .selectFrom('asset_entity_links as link')
    .innerJoin('assets as asset', 'asset.id', 'link.asset_id')
    .leftJoin('asset_versions as version', (join: any) =>
      join
        .onRef('version.asset_id', '=', 'asset.id')
        .onRef('version.version_number', '=', 'asset.current_version')
    )
    .select([
      'asset.id as asset_id',
      'asset.owner_id',
      'asset.title',
      'asset.original_filename',
      'asset.mime',
      'asset.size_bytes',
      'asset.no_ai_usage',
      'asset.status as asset_status',
      'asset.created_at',
      'version.status as version_status',
      'version.deleted_at as version_deleted_at',
    ])
    .where('link.entity_type', '=', 'task')
    .where('link.entity_id', '=', input.taskId)
    .where('asset.tenant_id', '=', input.tenantId)
    .where('asset.deleted_at', 'is', null)
    .where('asset.work_capture_id', 'is', null)
    .where(chatFileAccessPredicate('asset', input.tenantId, input.actingUserId))
    .orderBy('asset.created_at', 'asc')
    .orderBy('asset.id', 'asc')
    .execute()) as Array<Record<string, unknown>>
  if (rows.length === 0) {
    return { state: 'listed', items: [], total: 0, mail_attachments_not_listed: 0, has_more: false }
  }

  const mailRows = (await (db as any)
    .selectFrom('email_attachment as mail')
    .select(['mail.asset_id'])
    .where('mail.tenant_id', '=', input.tenantId)
    .where(
      'mail.asset_id',
      'in',
      rows.map((row) => row.asset_id)
    )
    .execute()) as Array<{ asset_id: string | null }>
  const mailAssetIds = new Set(mailRows.map((row) => row.asset_id))
  const listable = rows.filter((row) => !mailAssetIds.has(row.asset_id as string))

  const items = listable.slice(0, TASK_ATTACHMENT_CONTEXT_LIMIT).map((row) => {
    const stored =
      row.asset_status !== 'deleted' &&
      row.asset_status !== 'failed' &&
      row.version_deleted_at == null &&
      typeof row.version_status === 'string' &&
      STORED_VERSION_STATUSES.has(row.version_status)
    const reason = row.no_ai_usage === true ? 'ai_use_switched_off' : !stored ? 'not_stored' : null
    return {
      asset_id: String(row.asset_id),
      filename: String(row.original_filename ?? ''),
      title: typeof row.title === 'string' && row.title.length > 0 ? row.title : null,
      mime: typeof row.mime === 'string' && row.mime.length > 0 ? row.mime : null,
      size_bytes: toSize(row.size_bytes),
      readable: reason === null,
      not_readable_reason: reason,
      owned_by_acting_person: row.owner_id === input.actingUserId,
      created_at: toIso(row.created_at),
    } satisfies CanonicalAgentTaskAttachment
  })
  return {
    state: 'listed',
    items,
    total: rows.length,
    mail_attachments_not_listed: rows.length - listable.length,
    has_more: listable.length > items.length,
  }
}


const field = (name: string, value: string | null): string =>
  value == null || value === '' ? `    <${name} />` : `    <${name}>${escapeXml(value)}</${name}>`

/**
 * The prompt block. Same element as the chat's uploads (`<upload asset_id="…">` with `filename`,
 * `mime`, `size_bytes`), so an employee reads a Task file and a chat file the same way.
 */
export function renderTaskAttachments(
  attachments: CanonicalAgentTaskAttachments | null | undefined
): string[] {
  if (!attachments) return []
  if (attachments.state === 'no_acting_person') {
    return [
      '<task_attachments listed="false">',
      '  <not_listed reason="This run acts for no single person, so the files attached to the task are not shown to it." />',
      '</task_attachments>',
    ]
  }
  if (attachments.total === 0) {
    return ['<task_attachments>', '  <no_task_attachments />', '</task_attachments>']
  }
  return [
    `<task_attachments shown="${attachments.items.length}" total="${attachments.total}" has_more="${attachments.has_more}">`,
    ...attachments.items.flatMap((item) => [
      `  <upload asset_id="${escapeXml(item.asset_id)}">`,
      field('filename', item.filename),
      field('title', item.title),
      field('mime', item.mime),
      field('size_bytes', item.size_bytes === null ? null : String(item.size_bytes)),
      field('readable', String(item.readable)),
      field('not_readable_reason', item.not_readable_reason),
      field('owned_by_acting_person', String(item.owned_by_acting_person)),
      field('attached_at', item.created_at),
      '  </upload>',
    ]),
    ...(attachments.mail_attachments_not_listed > 0
      ? [
          `  <not_listed count="${attachments.mail_attachments_not_listed}" reason="Mail attachments linked to this task; read them through the mail tools, which apply the mailbox rules." />`,
        ]
      : []),
    ...(attachments.has_more
      ? [
          `  <not_listed count="${attachments.total - attachments.mail_attachments_not_listed - attachments.items.length}" reason="More files are attached than this list shows; say so instead of treating the list as complete." />`,
        ]
      : []),
    '</task_attachments>',
  ]
}
