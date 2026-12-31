import { getDatabaseTenantContext } from './DatabaseTenantContext'
import { PERSONAL_NOTE_TARGETS, readableNoteLink } from './NoteLinkAccess'
import { createHash, randomUUID } from 'crypto'
import { sql, type Transaction } from 'kysely'
import { getDatabase } from '../config/database'
import type { Database } from '../config/database'
import { getSupabaseServiceClient } from '../lib/auth'
import { NotFoundError, OperationError, ValidationError } from '../utils/errors'
import { auditLogService } from './logging/AuditLogService'
import { resolveMutationContext } from './logging/types'
import { noteFolderService } from './NoteFolderService'
import type { ActorType, RequestActorContext } from './logging/types'
import { preparedObjectRegistrationService } from './prepared-metadata'

const ASSET_BUCKET = 'assets'
const NOTES_FOLDER_NAME = 'notes'
const NOTE_FILENAME = 'note.md'
const MAX_PREVIEW_CHARS = 280

const ALLOWED_LINK_ENTITY_TYPES = new Set([
  'contact',
  'company',
  'task',
  'project',
  'email_thread',
  'email_message',
  'calendar_event',
  'asset',
])

const ALLOWED_LINK_TYPES = new Set<NoteLinkType>(['mention', 'related', 'source', 'attachment'])

// Checksum, preview and word count are all computed in memory before the storage upload, so
// reject pathological payloads here rather than after burning CPU on them.
const MAX_NOTE_CONTENT_BYTES = 10 * 1024 * 1024

// getById returns the newest versions only; older ones are paged through
// GET /api/notes/:id/versions. Capping without a total would misreport version_count, so the
// count travels alongside as version_total.
const VERSIONS_PAGE_SIZE = 100
const VERSION_CHECKPOINT_MIN_INTERVAL_MS = 5 * 60 * 1000
const VERSION_CHECKPOINT_MIN_CHAR_DELTA = 240

export type NoteStatus = 'active' | 'archived' | 'deleted'
export type NoteLinkType = 'mention' | 'related' | 'source' | 'attachment'
export type NoteLinkCreatedBy = 'user' | 'ai_employee' | 'system'

interface AcceptedCompanyMasterPlanChange {
  companyId: string
  noteId: string
  expectedCurrentAssetVersionId: string
  markdown: string
}

interface NoteLinkRow {
  id: string
  tenant_id: string
  note_id: string
  entity_type: string
  entity_id: string
  link_type: NoteLinkType
  created_by: NoteLinkCreatedBy
  confidence_score: number | null
  created_at: Date
  entity_label?: string
  entity_secondary?: string | null
}

export interface NoteLinkInput {
  entity_type: string
  entity_id: string
  link_type?: NoteLinkType
  created_by?: NoteLinkCreatedBy
  confidence_score?: number | null
}

export interface CreateNoteInput {
  tenantId: string
  ownerId: string
  title?: string
  initialMarkdown: string
  noteFolderId?: string | null
  links?: NoteLinkInput[]
}

export interface PreparedNoteCreate {
  tenantId: string
  ownerId: string
  noteFolderId: string | null
  title: string
  markdown: string
  previewText: string | null
  wordCount: number
  noteId: string
  assetId: string
  assetVersionId: string
  storagePath: string
  checksum: string
  sizeBytes: number
  links: Array<{
    entity_type: string
    entity_id: string
    link_type: NoteLinkType
    created_by: NoteLinkCreatedBy
    confidence_score: number | null
  }>
  context: ReturnType<typeof resolveMutationContext>
}

export interface UpdateNoteInput {
  title?: string
  status?: NoteStatus
  pinned?: boolean
  note_folder_id?: string | null
}

export interface CreateCheckpointInput {
  label: string
  note?: string | null
  versionNumber?: number
}

export interface ListNotesFilters {
  tenantId: string
  userId?: string
  status?: NoteStatus
  ownerId?: string
  noteFolderId?: string
  pinned?: boolean
  linkedEntityType?: string
  linkedEntityId?: string
  updatedFrom?: Date
  updatedTo?: Date
  search?: string
  sortBy?: 'updated_at' | 'created_at'
  sortOrder?: 'asc' | 'desc'
  limit?: number
}

export interface ListNotesPageFilters extends Omit<ListNotesFilters, 'limit'> {
  page?: number
  pageSize?: number
}

export interface ListNotesPageResult {
  items: any[]
  page_info: {
    page: number
    page_size: number
    total: number
    total_pages: number
    has_next_page: boolean
    has_previous_page: boolean
  }
}

export interface NoteContentPageResult {
  note: {
    id: string
    title: string
    status: NoteStatus
    pinned: boolean
    owner_id: string
    note_folder_id: string | null
    current_asset_version_id: string
    created_at: Date
    updated_at: Date
  }
  markdown: string
  page_info: {
    page: number
    page_size: number
    total: number
    total_pages: number
    has_next_page: boolean
    has_previous_page: boolean
  }
}

export interface LinkableEntitySearchResult {
  entity_type: string
  entity_id: string
  label: string
  secondary: string | null
}

function normalizeTitle(input: string | null | undefined): string {
  const value = (input || '').trim()
  if (!value) return 'Untitled note'
  return value.slice(0, 300)
}

function stripMarkdown(markdown: string): string {
  return markdown
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]+\)/g, ' ')
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/[*_~>-]+/g, ' ')
    .replace(/\r/g, '\n')
    .replace(/\s+/g, ' ')
    .trim()
}

function computePreview(markdown: string): string | null {
  const stripped = stripMarkdown(markdown)
  if (!stripped) return null
  return stripped.slice(0, MAX_PREVIEW_CHARS)
}

function computeWordCount(markdown: string): number {
  const stripped = stripMarkdown(markdown)
  if (!stripped) return 0
  return stripped.split(/\s+/).filter(Boolean).length
}

function normalizeMarkdown(markdown: string): string {
  // Null bytes break pg_dump/text search downstream; bare \r (old Mac endings) made the stored
  // content disagree with computePreview, which already normalised them.
  return markdown.replace(/\0/g, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n')
}

function shouldCreateCheckpointVersion(input: {
  now: Date
  markdown: string
  lastCheckpointAt?: Date | null
  lastCheckpointText?: string | null
}): boolean {
  if (!input.lastCheckpointAt) {
    return true
  }

  const elapsedMs = input.now.getTime() - input.lastCheckpointAt.getTime()
  if (elapsedMs >= VERSION_CHECKPOINT_MIN_INTERVAL_MS) {
    return true
  }

  const previousLength = (input.lastCheckpointText || '').length
  const currentLength = input.markdown.length
  const charDelta = Math.abs(currentLength - previousLength)

  return charDelta >= VERSION_CHECKPOINT_MIN_CHAR_DELTA
}

function storagePathForNote(tenantId: string, noteId: string, versionNumber: number): string {
  return `tenants/${tenantId}/notes/${noteId}/v${versionNumber}/${NOTE_FILENAME}`
}

function checksumFor(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex')
}

function toAssetAuditActorType(actorType: ActorType): 'user' | 'system' {
  if (actorType === 'user') return 'user'
  return 'system'
}

function toSafeConfidence(value: number | null | undefined): number | null {
  if (value === null || value === undefined) return null
  if (value < 0 || value > 1) {
    throw new OperationError('confidence_score must be between 0 and 1', 'VALIDATION_ERROR', 400)
  }
  return value
}

function noteReader(actor?: RequestActorContext) {
  return actor?.actorType === 'user' ? actor.actorId : actor?.principalUserId ?? getDatabaseTenantContext()?.userId
}

async function assertReadableNoteTargets(
  trx: Transaction<Database>, tenantId: string, links: NoteLinkInput[], actor?: RequestActorContext
) {
  const targets = links.filter(link => PERSONAL_NOTE_TARGETS.has(link.entity_type))
  if (!targets.length) return
  const result = await sql<{ count: number }>`
    with candidate as materialized (
      select * from unnest(${targets.map(link => link.entity_type)}::text[],
        ${targets.map(link => link.entity_id)}::uuid[]) as targets(entity_type, entity_id)
    )
    select count(*)::int as count from candidate
    where ${readableNoteLink('candidate', tenantId, noteReader(actor), { ai: actor?.actorType === 'ai_employee' })}
  `.execute(trx)
  if (result.rows[0]?.count !== targets.length) throw new NotFoundError('Note link target')
}

export class NoteService {
  private db: ReturnType<typeof getDatabase>
  private bucketEnsuredAt = 0
  private checkpointColumnsSupported: boolean | null = null

  constructor(db: ReturnType<typeof getDatabase> = getDatabase()) {
    this.db = db
  }

  private async supportsCheckpointColumns(executor: any = this.db): Promise<boolean> {
    if (this.checkpointColumnsSupported === true) {
      return true
    }

    const result = await sql<{ count: number }>`
      SELECT COUNT(*)::int AS count
      FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name = 'note_versions'
        AND column_name IN ('is_checkpoint', 'checkpoint_label', 'checkpoint_note')
    `.execute(executor)

    const supported = Number(result.rows[0]?.count || 0) === 3
    // Cache only positive detection so a pre-migration false does not stick forever.
    if (supported) {
      this.checkpointColumnsSupported = true
    }
    return supported
  }

  private readAcceptedCompanyMasterPlanChange(proposal: any): AcceptedCompanyMasterPlanChange | null {
    const actions = Array.isArray(proposal?.actions) ? proposal.actions : []
    const matchingActions = actions.filter(
      (action: any) => action?.type === 'company.master_plan.update'
    )
    if (matchingActions.length === 0) return null

    const invalid = () =>
      new OperationError(
        'The master plan proposal lacks an authenticated user acceptance or valid company, note, version, or content details.',
        'COMPANY_MASTER_PLAN_PROPOSAL_INVALID',
        409
      )
    if (
      !proposal ||
      proposal.status !== 'accepted' ||
      !proposal.decided_by_user_profile_id ||
      !proposal.decided_at ||
      !proposal.accepted_at ||
      matchingActions.length !== 1
    ) {
      throw invalid()
    }

    const metrics =
      proposal.performance_metrics && typeof proposal.performance_metrics === 'object'
        ? proposal.performance_metrics
        : {}
    const payload = matchingActions[0]?.payload
    const companyId = payload?.company_id
    const noteId = payload?.note_id
    const expectedCurrentAssetVersionId = payload?.expected_current_asset_version_id
    const rawMarkdown = payload?.markdown
    if (
      typeof companyId !== 'string' ||
      typeof noteId !== 'string' ||
      typeof expectedCurrentAssetVersionId !== 'string' ||
      typeof rawMarkdown !== 'string' ||
      proposal.company_id !== companyId ||
      metrics.source_entity_type !== 'company' ||
      metrics.source_entity_id !== companyId
    ) {
      throw invalid()
    }

    const markdown = normalizeMarkdown(rawMarkdown)
    return { companyId, noteId, expectedCurrentAssetVersionId, markdown }
  }

  private async assertAcceptedCompanyMasterPlanChange(
    trx: Transaction<Database>,
    tenantId: string,
    proposalId: string,
    change: AcceptedCompanyMasterPlanChange
  ): Promise<void> {
    const proposal = await trx
      .selectFrom('ai_proposal')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', proposalId)
      .forUpdate()
      .executeTakeFirst()
    const currentChange = this.readAcceptedCompanyMasterPlanChange(proposal)
    if (
      !currentChange ||
      currentChange.companyId !== change.companyId ||
      currentChange.noteId !== change.noteId ||
      currentChange.expectedCurrentAssetVersionId !== change.expectedCurrentAssetVersionId ||
      currentChange.markdown !== change.markdown
    ) {
      throw new OperationError(
        'The accepted master plan proposal changed before its update was applied.',
        'COMPANY_MASTER_PLAN_PROPOSAL_CHANGED',
        409
      )
    }

    const company = await trx
      .selectFrom('company')
      .select(['id', 'master_plan_note_id'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', change.companyId)
      .where('deleted_at', 'is', null)
      .forUpdate()
      .executeTakeFirst()
    if (!company || company.master_plan_note_id !== change.noteId) {
      throw new OperationError(
        'The company master plan changed before this proposal was applied.',
        'COMPANY_MASTER_PLAN_CHANGED',
        409
      )
    }
  }

  private async assertAgentCannotMutateCompanyMasterPlan(
    trx: Transaction<Database>,
    tenantId: string,
    noteId: string,
    actorContext: RequestActorContext | undefined
  ): Promise<void> {
    if (actorContext?.actorType !== 'ai_employee') return
    const boundCompany = await trx
      .selectFrom('company')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('master_plan_note_id', '=', noteId)
      .forUpdate()
      .executeTakeFirst()
    if (boundCompany) {
      throw new OperationError(
        'Company master plan changes must be applied through an accepted proposal.',
        'COMPANY_MASTER_PLAN_PROPOSAL_REQUIRED',
        403
      )
    }
  }

  private async enrichNoteLinks(tenantId: string, links: NoteLinkRow[]): Promise<NoteLinkRow[]> {
    if (links.length === 0) {
      return links
    }

    const contactIds = Array.from(
      new Set(links.filter((link) => link.entity_type === 'contact').map((link) => link.entity_id))
    )

    const contactLabelMap = new Map<string, { label: string; secondary: string | null }>()
    if (contactIds.length > 0) {
      const rows = await this.db
        .selectFrom('contact as p')
        .select([
          'p.id as entity_id',
          sql<string>`trim(concat_ws(' ', p.first_name, p.last_name))`.as('label'),
          sql<string | null>`nullif(p.contacts->>'email', '')`.as('secondary'),
        ])
        .where('p.tenant_id', '=', tenantId)
        .where('p.id', 'in', contactIds)
        .execute()

      for (const row of rows) {
        contactLabelMap.set(row.entity_id, {
          label: row.label || 'Unnamed person',
          secondary: row.secondary || null,
        })
      }
    }

    return links.map((link) => {
      if (link.entity_type !== 'contact') {
        return link
      }
      const person = contactLabelMap.get(link.entity_id)
      if (!person) {
        return link
      }
      return {
        ...link,
        entity_label: person.label,
        entity_secondary: person.secondary,
      }
    })
  }

  async prepareCreate(
    input: CreateNoteInput,
    actorContext?: RequestActorContext
  ): Promise<PreparedNoteCreate> {
    const title = normalizeTitle(input.title)
    const markdown = normalizeMarkdown(input.initialMarkdown || '')
    const previewText = computePreview(markdown)
    const wordCount = computeWordCount(markdown)
    const noteId = randomUUID()
    const assetId = randomUUID()
    const assetVersionId = randomUUID()
    const storagePath = storagePathForNote(input.tenantId, noteId, 1)
    const checksum = checksumFor(markdown)
    const sizeBytes = Buffer.byteLength(markdown, 'utf8')
    const links = this.normalizeLinks(input.links || [], actorContext?.actorType || 'user')
    const context = resolveMutationContext(input.tenantId, actorContext)
    await this.ensureBucketExists()
    await this.uploadMarkdown(storagePath, markdown)

    return {
      tenantId: input.tenantId,
      ownerId: input.ownerId,
      noteFolderId: input.noteFolderId ?? null,
      title,
      markdown,
      previewText,
      wordCount,
      noteId,
      assetId,
      assetVersionId,
      storagePath,
      checksum,
      sizeBytes,
      links,
      context,
    }
  }

  async createWithinTransaction(
    trx: Transaction<Database>,
    input: CreateNoteInput,
    actorContext: RequestActorContext | undefined,
    prepared: PreparedNoteCreate
  ): Promise<{ id: string; created: true }> {
    if (
      prepared.tenantId !== input.tenantId ||
      prepared.ownerId !== input.ownerId ||
      prepared.noteFolderId !== (input.noteFolderId ?? null) ||
      prepared.title !== normalizeTitle(input.title) ||
      prepared.markdown !== normalizeMarkdown(input.initialMarkdown || '')
    ) {
      throw new OperationError(
        'Prepared note does not match the requested note',
        'NOTE_PREPARATION_MISMATCH',
        409
      )
    }
    if (
      actorContext &&
      (actorContext.actorType !== prepared.context.actorType ||
        actorContext.actorId !== prepared.context.actorId ||
        (actorContext.tenantId != null && actorContext.tenantId !== input.tenantId))
    ) {
      throw new OperationError(
        'Prepared note actor does not match the transaction actor',
        'NOTE_PREPARATION_MISMATCH',
        409
      )
    }

    const {
      title,
      markdown,
      previewText,
      wordCount,
      noteId,
      assetId,
      assetVersionId,
      storagePath,
      checksum,
      sizeBytes,
      links,
      context,
    } = prepared

    if (input.noteFolderId) {
      await this.ensureNoteFolderExists(trx, input.tenantId, input.noteFolderId)
    }

    await assertReadableNoteTargets(trx, input.tenantId, links, actorContext)
    const notesDamFolderId = await this.ensureNotesDamFolder(trx, input.tenantId, context.actorId)

    const now = new Date()

    await trx
      .insertInto('assets')
      .values({
        id: assetId,
        tenant_id: input.tenantId,
        owner_id: input.ownerId,
        title,
        description: null,
        original_filename: NOTE_FILENAME,
        mime: 'text/markdown',
        size_bytes: sizeBytes,
        read_only: false,
        no_ai_usage: false,
        current_version: 1,
        status: 'uploading',
        created_at: now,
        updated_at: now,
      })
      .execute()

    await trx
      .insertInto('asset_versions')
      .values({
        id: assetVersionId,
        asset_id: assetId,
        version_number: 1,
        storage_bucket: ASSET_BUCKET,
        storage_path: storagePath,
        filename: NOTE_FILENAME,
        mime: 'text/markdown',
        size_bytes: sizeBytes,
        checksum,
        metadata: {
          note_id: noteId,
          source: 'notes',
        },
        status: 'uploading',
        created_by: context.actorId,
        created_at: now,
        updated_at: now,
      })
      .execute()

    await trx
      .insertInto('asset_folder_map')
      .values({
        asset_id: assetId,
        folder_id: notesDamFolderId,
        created_at: now,
      })
      .onConflict((oc) => oc.columns(['asset_id', 'folder_id']).doNothing())
      .execute()

    await trx
      .insertInto('asset_entity_links')
      .values({
        asset_id: assetId,
        entity_type: 'note',
        entity_id: noteId,
        created_at: now,
      })
      .onConflict((oc) => oc.columns(['asset_id', 'entity_type', 'entity_id']).doNothing())
      .execute()

    await trx
      .insertInto('notes')
      .values({
        id: noteId,
        tenant_id: input.tenantId,
        owner_id: input.ownerId,
        title,
        status: 'active',
        pinned: false,
        note_folder_id: input.noteFolderId || null,
        current_asset_id: assetId,
        current_asset_version_id: assetVersionId,
        preview_text: previewText,
        word_count: wordCount,
        created_at: now,
        updated_at: now,
        deleted_at: null,
      })
      .execute()

    await trx
      .insertInto('note_versions')
      .values({
        id: randomUUID(),
        tenant_id: input.tenantId,
        note_id: noteId,
        asset_version_id: assetVersionId,
        version_number: 1,
        ...((await this.supportsCheckpointColumns(trx))
          ? {
              is_checkpoint: false,
              checkpoint_label: null,
              checkpoint_note: null,
            }
          : {}),
        created_by: context.actorId,
        created_at: now,
      })
      .execute()

    const insertedLinks: NoteLinkRow[] = []
    for (const link of links) {
      const inserted = await trx
        .insertInto('note_links')
        .values({
          id: randomUUID(),
          tenant_id: input.tenantId,
          note_id: noteId,
          entity_type: link.entity_type,
          entity_id: link.entity_id,
          link_type: link.link_type,
          created_by: link.created_by,
          confidence_score: link.confidence_score,
          created_at: now,
        })
        .onConflict((oc) =>
          oc.columns(['tenant_id', 'note_id', 'entity_type', 'entity_id', 'link_type']).doNothing()
        )
        .returningAll()
        .executeTakeFirst()

      if (inserted) {
        insertedLinks.push(inserted as unknown as NoteLinkRow)
      }
    }

    await trx
      .updateTable('asset_versions')
      .set({
        size_bytes: sizeBytes,
        checksum,
        status: 'ready',
        updated_at: new Date(),
      })
      .where('id', '=', assetVersionId)
      .execute()

    await trx
      .insertInto('asset_text')
      .values({
        asset_version_id: assetVersionId,
        text_plain: markdown,
        text_source: 'md',
        confidence: 1,
        created_at: new Date(),
        updated_at: new Date(),
      })
      .onConflict((oc) =>
        oc.column('asset_version_id').doUpdateSet({
          text_plain: markdown,
          text_source: 'md',
          confidence: 1,
          updated_at: new Date(),
        })
      )
      .execute()

    await trx
      .updateTable('assets')
      .set({
        status: 'ready',
        mime: 'text/markdown',
        size_bytes: sizeBytes,
        current_version: 1,
        updated_at: new Date(),
      })
      .where('id', '=', assetId)
      .execute()

    await trx
      .insertInto('asset_audit_log')
      .values([
        {
          id: randomUUID(),
          asset_id: assetId,
          asset_version_id: assetVersionId,
          tenant_id: input.tenantId,
          action: 'upload',
          actor_id: context.actorId,
          actor_type: toAssetAuditActorType(context.actorType),
          metadata: {
            source: 'notes',
            note_id: noteId,
          },
          created_at: now,
        },
        {
          id: randomUUID(),
          asset_id: assetId,
          asset_version_id: assetVersionId,
          tenant_id: input.tenantId,
          action: 'upload_finalize',
          actor_id: context.actorId,
          actor_type: toAssetAuditActorType(context.actorType),
          metadata: {
            source: 'notes',
            note_id: noteId,
            size_bytes: sizeBytes,
          },
          created_at: now,
        },
      ])
      .execute()

    await auditLogService.logMutation(trx, context, {
      action: 'create',
      entityType: 'note',
      entityId: noteId,
      revisions: [
        {
          tableName: 'notes',
          recordPk: noteId,
          op: 'I',
          after: {
            id: noteId,
            tenant_id: input.tenantId,
            owner_id: input.ownerId,
            title,
            status: 'active',
            pinned: false,
            note_folder_id: input.noteFolderId || null,
            current_asset_id: assetId,
            current_asset_version_id: assetVersionId,
            preview_text: previewText,
            word_count: wordCount,
          },
        },
        {
          tableName: 'note_versions',
          recordPk: assetVersionId,
          op: 'I',
          after: {
            note_id: noteId,
            asset_version_id: assetVersionId,
            version_number: 1,
          },
        },
        ...insertedLinks.map((link) => ({
          tableName: 'note_links',
          recordPk: link.id,
          op: 'I' as const,
          after: link as unknown as Record<string, unknown>,
        })),
      ],
    })
    return { id: noteId, created: true }
  }

  async cleanupFailedCreate(prepared: PreparedNoteCreate): Promise<void> {
    await this.removeMarkdown(prepared.storagePath)
  }

  async afterCreateCommitted(tenantId: string, noteId: string): Promise<void> {
    await preparedObjectRegistrationService.registerNoteById(tenantId, noteId)
  }

  async create(rawInput: CreateNoteInput, actorContext?: RequestActorContext): Promise<any> {
    // A note SARA writes with no folder named goes to the tenant's "SARA & Team" folder.
    const input: CreateNoteInput =
      !rawInput.noteFolderId && actorContext?.actorType === 'ai_employee'
        ? {
            ...rawInput,
            noteFolderId: await noteFolderService.ensureSaraTeamFolder(
              rawInput.tenantId,
              rawInput.ownerId
            ),
          }
        : rawInput
    const prepared = await this.prepareCreate(input, actorContext)
    try {
      await this.db
        .transaction()
        .execute((trx) => this.createWithinTransaction(trx, input, actorContext, prepared))
    } catch (error) {
      await this.cleanupFailedCreate(prepared)
      throw error
    }

    const note = await this.getByIdInternal(input.tenantId, prepared.noteId, true, noteReader(actorContext))
    await this.afterCreateCommitted(input.tenantId, prepared.noteId)
    return note
  }

  private buildListQuery(filters: ListNotesFilters): any {
    let query: any = this.db.selectFrom('notes as n').where('n.tenant_id', '=', filters.tenantId)

    if (filters.status) {
      query = query.where('n.status', '=', filters.status)
    } else {
      query = query.where('n.status', '!=', 'deleted')
    }

    if (filters.ownerId) {
      query = query.where('n.owner_id', '=', filters.ownerId)
    }

    if (filters.noteFolderId) {
      query = query.where('n.note_folder_id', '=', filters.noteFolderId)
    }

    if (typeof filters.pinned === 'boolean') {
      query = query.where('n.pinned', '=', filters.pinned)
    }

    if (filters.linkedEntityType && filters.linkedEntityId) {
      query = query.where(
        sql<boolean>`exists (
          select 1
          from note_links nl
          where nl.tenant_id = n.tenant_id
            and nl.note_id = n.id
            and nl.entity_type = ${filters.linkedEntityType}
            and nl.entity_id = ${filters.linkedEntityId}::uuid
            and ${readableNoteLink('nl', filters.tenantId, filters.userId)}
        )`
      )
    }

    if (filters.updatedFrom) {
      query = query.where('n.updated_at', '>=', filters.updatedFrom)
    }

    if (filters.updatedTo) {
      query = query.where('n.updated_at', '<=', filters.updatedTo)
    }

    if (filters.search && filters.search.trim()) {
      const term = `%${filters.search.trim()}%`
      query = query.where((eb: any) =>
        eb.or([
          eb('n.title', 'ilike', term),
          eb('n.preview_text', 'ilike', term),
          sql<boolean>`exists (
            select 1
            from asset_text at
            where at.asset_version_id = n.current_asset_version_id
              and at.text_plain ilike ${term}
          )`,
        ])
      )
    }

    return query
  }

  private orderListQuery(query: any, filters: ListNotesFilters): any {
    const sortOrder = filters.sortOrder === 'asc' ? 'asc' : 'desc'
    query = query.orderBy('n.pinned', 'desc')
    if (filters.sortBy === 'created_at') {
      query = query.orderBy('n.created_at', sortOrder)
    } else {
      query = query.orderBy('n.updated_at', sortOrder)
    }
    return query.orderBy('n.id', sortOrder)
  }

  private async enrichListedNotes(tenantId: string, notes: any[], userId?: string): Promise<any[]> {
    const noteIds = notes.map((n) => n.id)
    if (noteIds.length === 0) return []

    const [linkCounts, versionCounts] = await Promise.all([
      this.db
        .selectFrom('note_links')
        .where(readableNoteLink('note_links', tenantId, userId))
        .select(['note_id'])
        .select((eb) => eb.fn.countAll<number>().as('count'))
        .where('tenant_id', '=', tenantId)
        .where('note_id', 'in', noteIds)
        .groupBy('note_id')
        .execute(),
      this.db
        .selectFrom('note_versions')
        .select(['note_id'])
        .select((eb) => eb.fn.max<number>('version_number').as('max_version'))
        .where('tenant_id', '=', tenantId)
        .where('note_id', 'in', noteIds)
        .groupBy('note_id')
        .execute(),
    ])

    const linkCountMap = new Map(linkCounts.map((row) => [row.note_id, Number(row.count || 0)]))
    const versionMap = new Map(
      versionCounts.map((row) => [row.note_id, Number(row.max_version || 1)])
    )

    return notes.map((note) => ({
      ...note,
      link_count: linkCountMap.get(note.id) || 0,
      version_count: versionMap.get(note.id) || 1,
    }))
  }

  async list(filters: ListNotesFilters): Promise<any[]> {
    const limit = Math.max(1, Math.min(filters.limit || 100, 200))
    const notes = await this.orderListQuery(this.buildListQuery(filters).selectAll('n'), filters)
      .limit(limit)
      .execute()
    return this.enrichListedNotes(filters.tenantId, notes, filters.userId)
  }

  async listPage(filters: ListNotesPageFilters): Promise<ListNotesPageResult> {
    const page = Math.max(1, Math.trunc(filters.page || 1))
    const pageSize = Math.max(1, Math.min(Math.trunc(filters.pageSize || 50), 100))
    const listFilters: ListNotesFilters = { ...filters, limit: pageSize }
    // Kysely builders are mutable: sharing one instance between the concurrent count and page
    // queries lets each see the other's appended selections. Build two independent queries.
    const [totalRow, notes] = await Promise.all([
      this.buildListQuery(listFilters)
        .select((eb: any) => eb.fn.countAll().as('count'))
        .executeTakeFirst(),
      this.orderListQuery(this.buildListQuery(listFilters).selectAll('n'), listFilters)
        .limit(pageSize)
        .offset((page - 1) * pageSize)
        .execute(),
    ])
    const total = Number(totalRow?.count || 0)
    const totalPages = total === 0 ? 0 : Math.ceil(total / pageSize)

    return {
      items: await this.enrichListedNotes(filters.tenantId, notes, filters.userId),
      page_info: {
        page,
        page_size: pageSize,
        total,
        total_pages: totalPages,
        has_next_page: page < totalPages,
        has_previous_page: page > 1 && total > 0,
      },
    }
  }

  async getContentPage(input: {
    tenantId: string
    noteId: string
    page?: number
    pageSize?: number
  }): Promise<NoteContentPageResult> {
    const page = Math.max(1, Math.trunc(input.page || 1))
    const pageSize = Math.max(500, Math.min(Math.trunc(input.pageSize || 12_000), 12_000))
    const offset = (page - 1) * pageSize
    const row = await this.db
      .selectFrom('notes as n')
      .leftJoin('asset_text as at', 'at.asset_version_id', 'n.current_asset_version_id')
      .select([
        'n.id',
        'n.title',
        'n.status',
        'n.pinned',
        'n.owner_id',
        'n.note_folder_id',
        'n.current_asset_version_id',
        'n.created_at',
        'n.updated_at',
        sql<string>`substring(
          coalesce(at.text_plain, '')
          from ${offset + 1}::integer
          for ${pageSize}::integer
        )`.as('markdown'),
        sql<number>`char_length(coalesce(at.text_plain, ''))`.as('total_chars'),
      ])
      .where('n.tenant_id', '=', input.tenantId)
      .where('n.id', '=', input.noteId)
      .where('n.status', '!=', 'deleted')
      .executeTakeFirst()

    if (!row || !row.current_asset_version_id) {
      throw new NotFoundError('Note')
    }

    const total = Number(row.total_chars || 0)
    const totalPages = Math.max(1, Math.ceil(total / pageSize))
    return {
      note: {
        id: row.id,
        title: row.title,
        status: row.status as NoteStatus,
        pinned: row.pinned,
        owner_id: row.owner_id,
        note_folder_id: row.note_folder_id,
        current_asset_version_id: row.current_asset_version_id,
        created_at: row.created_at,
        updated_at: row.updated_at,
      },
      markdown: row.markdown || '',
      page_info: {
        page,
        page_size: pageSize,
        total,
        total_pages: totalPages,
        has_next_page: page < totalPages,
        has_previous_page: page > 1,
      },
    }
  }

  async searchLinkableEntities(input: {
    tenantId: string
    userId?: string
    query: string
    entityType?: string
    limit?: number
  }): Promise<LinkableEntitySearchResult[]> {
    const term = input.query.trim()
    const requested = input.entityType?.trim()
    if (!term || (requested && !ALLOWED_LINK_ENTITY_TYPES.has(requested))) return []

    const { tenantId } = input
    const userId = input.userId ?? getDatabaseTenantContext()?.userId
    const limit = Math.max(1, Math.min(input.limit || 8, 20))
    const like = `%${term}%`
    // Preserve the picker's ILIKE wildcards. The indexed lookup only needs a
    // necessary literal fragment. The original fields still decide the match.
    const literal = term.split('\\')[0]!.split(/[%_]/).sort((a, b) => b.length - a.length)[0]!
    const candidates = {
      contact: sql`select p.id, coalesce(nullif(trim(concat_ws(' ', p.first_name, p.last_name)), ''), 'Unnamed person') label,
          nullif(p.contacts->>'email', '') secondary, p.updated_at stamp
        from contact p where p.tenant_id = ${tenantId}::uuid and (
          trim(concat_ws(' ', p.first_name, p.last_name)) ilike ${like}
          or coalesce(p.contacts->>'email', '') ilike ${like})`,
      company: sql`select c.id, coalesce(nullif(c.name, ''), 'Unnamed company') label,
          nullif(c.industry, '') secondary, c.updated_at stamp
        from company c where c.tenant_id = ${tenantId}::uuid and (
          c.name ilike ${like} or coalesce(c.contacts->>'email', '') ilike ${like})`,
      task: sql`select t.id, coalesce(nullif(t.title, ''), 'Untitled task') label,
          nullif(t.status::text, '') secondary, t.updated_at stamp
        from task t where t.tenant_id = ${tenantId}::uuid and t.deleted_at is null
          and (t.title ilike ${like} or t.description ilike ${like})`,
      project: sql`select p.id, coalesce(nullif(p.name, ''), 'Untitled project') label,
          nullif(p.status::text, '') secondary, p.updated_at stamp
        from project p where p.tenant_id = ${tenantId}::uuid and (p.name ilike ${like} or p.description ilike ${like})`,
      email_thread: sql`select et.id, coalesce(nullif(et.subject_norm, ''), '(No subject)') label,
          concat(et.message_count::text, ' messages') secondary, et.last_message_at stamp
        from email_thread et where et.tenant_id = ${tenantId}::uuid and et.deleted_at is null
          and et.subject_norm ilike ${like}`,
      email_message: sql`select em.id, coalesce(nullif(em.subject, ''), '(No subject)') label,
          nullif(coalesce(em.from_addr->>'email', em.from_addr->>'name'), '') secondary, em.updated_at stamp
        from public.sara_email_search_candidates_v2(${tenantId}::uuid, ${userId ?? null}::uuid,
          ${literal}, '{}'::uuid[], null, null, null) hit
        join email_message em on em.id = hit.id and em.tenant_id = ${tenantId}::uuid
        where em.deleted_at is null and (em.subject ilike ${like} or em.snippet ilike ${like}
          or coalesce(em.from_addr->>'email', '') ilike ${like})`,
      calendar_event: sql`select ce.id, coalesce(nullif(ce.title, ''), '(No title)') label,
          to_char(ce.start_time, 'YYYY-MM-DD HH24:MI') secondary, ce.updated_at stamp
        from calendar_event ce where ce.tenant_id = ${tenantId}::uuid and ce.user_id = ${userId ?? null}::uuid
          and ce.deleted_at is null and (ce.title ilike ${like} or ce.description ilike ${like})`,
      asset: sql`select a.id, coalesce(nullif(a.title, ''), nullif(a.original_filename, ''), 'Untitled asset') label,
          nullif(a.mime, '') secondary, a.updated_at stamp
        from "assets" as "a" where a.tenant_id = ${tenantId}::uuid and a.deleted_at is null
          and (a.title ilike ${like} or a.original_filename ilike ${like} or a.mime ilike ${like})`,
    }
    // Preserve the old type priority and recency order. Only shared branches
    // can be limited before authorization. A hidden hit must not consume a slot.
    const branches = Object.entries(candidates).flatMap(([type, query], priority) => {
      if ((requested && requested !== type) || (!userId && type === 'email_message')) return []
      const shared = !PERSONAL_NOTE_TARGETS.has(type)
      return [sql`(select ${sql.lit(priority)} priority, ${sql.lit(type)}::text entity_type,
        hit.id entity_id, hit.label, hit.secondary, hit.stamp from (${query}) hit
        ${shared ? sql`order by hit.stamp desc limit ${limit}` : sql``})`]
    })
    if (!branches.length) return []
    const access = requested && !PERSONAL_NOTE_TARGETS.has(requested)
      ? sql`true` : readableNoteLink('candidate', tenantId, userId)
    const page = await sql<LinkableEntitySearchResult>`
      with candidate as materialized (${sql.join(branches, sql` union all `)})
      select entity_type, entity_id, label, secondary from candidate
      where ${access} order by priority, stamp desc limit ${limit}
    `.execute(this.db)
    return page.rows
  }

  async getById(tenantId: string, noteId: string, userId?: string): Promise<any> {
    return this.getByIdInternal(tenantId, noteId, false, userId)
  }

  async getByIdInternal(tenantId: string, noteId: string, includeDeleted = false,
    userId = getDatabaseTenantContext()?.userId): Promise<any> {
    let query = this.db
      .selectFrom('notes')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', noteId)
    if (!includeDeleted) {
      query = query.where('status', '!=', 'deleted').where('deleted_at', 'is', null)
    }
    const note = await query.executeTakeFirst()

    if (!note) {
      throw new NotFoundError('Note')
    }

    const [links, versions, folder, versionTotalRow] = await Promise.all([
      this.db
        .selectFrom('note_links')
        .where(readableNoteLink('note_links', tenantId, userId))
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('note_id', '=', noteId)
        .orderBy('created_at', 'asc')
        .execute(),
      this.versionPageQuery(tenantId, noteId, 0, VERSIONS_PAGE_SIZE).execute(),
      note.note_folder_id
        ? this.db
            .selectFrom('note_folder')
            .select(['id', 'name', 'parent_id'])
            .where('tenant_id', '=', tenantId)
            .where('id', '=', note.note_folder_id)
            .where('deleted_at', 'is', null)
            .executeTakeFirst()
        : Promise.resolve(null),
      this.db
        .selectFrom('note_versions')
        .select((eb) => eb.fn.countAll().as('count'))
        .where('tenant_id', '=', tenantId)
        .where('note_id', '=', noteId)
        .executeTakeFirst(),
    ])

    const enrichedLinks = await this.enrichNoteLinks(tenantId, links as NoteLinkRow[])

    const currentVersion =
      versions.find((row) => row.asset_version_id === note.current_asset_version_id) || null

    return {
      ...note,
      current_version_number: currentVersion?.version_number || null,
      folder,
      links: enrichedLinks,
      versions,
      version_total: Number(versionTotalRow?.count || 0),
    }
  }

  async listVersions(
    tenantId: string,
    noteId: string,
    offset: number,
    limit: number
  ): Promise<{ versions: unknown[]; total: number }> {
    const note = await this.db
      .selectFrom('notes')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('id', '=', noteId)
      .where('status', '!=', 'deleted')
      .where('deleted_at', 'is', null)
      .executeTakeFirst()
    if (!note) {
      throw new NotFoundError('Note')
    }
    const [versions, totalRow] = await Promise.all([
      this.versionPageQuery(
        tenantId,
        noteId,
        offset,
        Math.min(limit, VERSIONS_PAGE_SIZE)
      ).execute(),
      this.db
        .selectFrom('note_versions')
        .select((eb) => eb.fn.countAll().as('count'))
        .where('tenant_id', '=', tenantId)
        .where('note_id', '=', noteId)
        .executeTakeFirst(),
    ])
    return { versions, total: Number(totalRow?.count || 0) }
  }

  private versionPageQuery(tenantId: string, noteId: string, offset: number, limit: number) {
    return this.db
      .selectFrom('note_versions as nv')
      .innerJoin('asset_versions as av', 'av.id', 'nv.asset_version_id')
      .select([
        'nv.id',
        'nv.note_id',
        'nv.asset_version_id',
        'nv.version_number',
        sql<boolean>`coalesce((to_jsonb(nv)->>'is_checkpoint')::boolean, false)`.as(
          'is_checkpoint'
        ),
        sql<string | null>`nullif(to_jsonb(nv)->>'checkpoint_label', '')`.as('checkpoint_label'),
        sql<string | null>`nullif(to_jsonb(nv)->>'checkpoint_note', '')`.as('checkpoint_note'),
        'nv.created_by',
        'nv.created_at',
        'av.mime',
        'av.size_bytes',
        'av.filename',
        'av.storage_bucket',
        'av.storage_path',
        'av.status',
      ])
      .where('nv.tenant_id', '=', tenantId)
      .where('nv.note_id', '=', noteId)
      .orderBy('nv.version_number', 'desc')
      .limit(limit)
      .offset(offset)
  }

  async updateMetadata(
    tenantId: string,
    noteId: string,
    input: UpdateNoteInput,
    actorContext?: RequestActorContext
  ): Promise<any> {
    await this.db.transaction().execute(async (trx) => {
      const existing = await trx
        .selectFrom('notes')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('id', '=', noteId)
        .forUpdate()
        .executeTakeFirst()

      if (!existing) {
        throw new NotFoundError('Note')
      }

      await this.assertAgentCannotMutateCompanyMasterPlan(trx, tenantId, noteId, actorContext)

      if (input.note_folder_id) {
        await this.ensureNoteFolderExists(trx, tenantId, input.note_folder_id)
      }

      const context = resolveMutationContext(tenantId, actorContext)
      const patch: Record<string, unknown> = {
        updated_at: new Date(),
      }

      if (input.title !== undefined) {
        patch.title = normalizeTitle(input.title)
      }
      if (input.pinned !== undefined) {
        patch.pinned = input.pinned
      }
      if (input.status !== undefined) {
        patch.status = input.status
        patch.deleted_at = input.status === 'deleted' ? new Date() : null
      }
      if (input.note_folder_id !== undefined) {
        patch.note_folder_id = input.note_folder_id
      }

      const updated = await trx
        .updateTable('notes')
        .set(patch)
        .where('tenant_id', '=', tenantId)
        .where('id', '=', noteId)
        .returningAll()
        .executeTakeFirstOrThrow()

      await auditLogService.logMutation(trx, context, {
        action: patch.status === 'deleted' ? 'soft_delete' : 'update',
        entityType: 'note',
        entityId: noteId,
        revisions: [
          {
            tableName: 'notes',
            recordPk: noteId,
            op: 'U',
            before: existing as unknown as Record<string, unknown>,
            after: updated as unknown as Record<string, unknown>,
          },
        ],
      })
    })

    const note = await this.getByIdInternal(tenantId, noteId, true, noteReader(actorContext))
    await preparedObjectRegistrationService.registerNoteById(tenantId, noteId)
    return note
  }

  async getContent(
    tenantId: string,
    noteId: string,
    requestedVersion?: number
  ): Promise<{
    note_id: string
    markdown: string
    asset_id: string
    asset_version_id: string
    version_number: number
    updated_at: Date
  }> {
    const note = await this.db
      .selectFrom('notes')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', noteId)
      .where('status', '!=', 'deleted')
      .where('deleted_at', 'is', null)
      .executeTakeFirst()

    if (!note) {
      throw new NotFoundError('Note')
    }

    if (!note.current_asset_id || !note.current_asset_version_id) {
      throw new OperationError('Note is missing DAM content pointers', 'INVALID_STATE', 500)
    }

    const version = requestedVersion
      ? await this.db
          .selectFrom('note_versions as nv')
          .innerJoin('asset_versions as av', 'av.id', 'nv.asset_version_id')
          .select([
            'nv.version_number',
            'nv.asset_version_id',
            'av.storage_bucket',
            'av.storage_path',
            'av.updated_at',
          ])
          .where('nv.tenant_id', '=', tenantId)
          .where('nv.note_id', '=', noteId)
          .where('nv.version_number', '=', requestedVersion)
          .executeTakeFirst()
      : await this.db
          .selectFrom('asset_versions as av')
          .leftJoin('note_versions as nv', (join) =>
            join
              .onRef('nv.asset_version_id', '=', 'av.id')
              .on('nv.tenant_id', '=', tenantId)
              .on('nv.note_id', '=', noteId)
          )
          .select([
            'av.id as asset_version_id',
            'av.storage_bucket',
            'av.storage_path',
            'av.updated_at',
            'nv.version_number',
          ])
          .where('av.id', '=', note.current_asset_version_id)
          .executeTakeFirst()

    if (!version) {
      throw new NotFoundError('Note version')
    }

    const markdown = await this.downloadMarkdown(version.storage_bucket, version.storage_path)

    const latestCheckpoint =
      requestedVersion === undefined
        ? await this.db
            .selectFrom('note_versions')
            .select((eb) => eb.fn.max<number>('version_number').as('max_version'))
            .where('tenant_id', '=', tenantId)
            .where('note_id', '=', noteId)
            .executeTakeFirst()
        : null

    return {
      note_id: note.id,
      markdown,
      asset_id: note.current_asset_id,
      asset_version_id: version.asset_version_id,
      version_number:
        Number(version.version_number || latestCheckpoint?.max_version || 1) > 0
          ? Number(version.version_number || latestCheckpoint?.max_version || 1)
          : 1,
      updated_at: version.updated_at,
    }
  }

  async updateAcceptedCompanyMasterPlanProposal(
    tenantId: string,
    proposalId: string,
    actorContext: RequestActorContext
  ): Promise<any | null> {
    if (actorContext.actorType !== 'ai_employee' && actorContext.actorType !== 'user') {
      throw new OperationError(
        'A trusted user or AI employee must apply the accepted master plan proposal.',
        'FORBIDDEN',
        403
      )
    }

    const proposal = await this.db
      .selectFrom('ai_proposal')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', proposalId)
      .executeTakeFirst()
    if (!proposal) return null
    const change = this.readAcceptedCompanyMasterPlanChange(proposal)
    if (!change) return null

    return this.updateContent(tenantId, change.noteId, change.markdown, actorContext, {
      expectedCurrentAssetVersionId: change.expectedCurrentAssetVersionId,
      acceptedCompanyMasterPlanProposalId: proposalId,
      acceptedCompanyMasterPlanCompanyId: change.companyId,
    })
  }

  async updateContent(
    tenantId: string,
    noteId: string,
    markdownInput: string,
    actorContext?: RequestActorContext,
    options?: {
      expectedCurrentAssetVersionId?: string
      acceptedCompanyMasterPlanProposalId?: string
      acceptedCompanyMasterPlanCompanyId?: string
    }
  ): Promise<any> {
    const markdown = normalizeMarkdown(markdownInput || '')
    const previewText = computePreview(markdown)
    const wordCount = computeWordCount(markdown)
    const checksum = checksumFor(markdown)
    const sizeBytes = Buffer.byteLength(markdown, 'utf8')
    if (sizeBytes > MAX_NOTE_CONTENT_BYTES) {
      throw new ValidationError('Note content exceeds the 10 MB limit')
    }
    const context = resolveMutationContext(tenantId, actorContext)

    const acceptedChange = options?.acceptedCompanyMasterPlanProposalId
      ? {
          companyId: options.acceptedCompanyMasterPlanCompanyId ?? '',
          noteId,
          expectedCurrentAssetVersionId: options.expectedCurrentAssetVersionId ?? '',
          markdown,
        }
      : null

    await this.ensureBucketExists()

    const plan = await this.db.transaction().execute(async (trx) => {
      const existing = await trx
        .selectFrom('notes')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('id', '=', noteId)
        .forUpdate()
        .executeTakeFirst()

      if (!existing) {
        throw new NotFoundError('Note')
      }

      if (acceptedChange) {
        if (!acceptedChange.companyId || !acceptedChange.expectedCurrentAssetVersionId) {
          throw new OperationError(
            'The accepted master plan proposal is missing its company or version binding.',
            'COMPANY_MASTER_PLAN_PROPOSAL_INVALID',
            409
          )
        }
        await this.assertAcceptedCompanyMasterPlanChange(
          trx,
          tenantId,
          options!.acceptedCompanyMasterPlanProposalId!,
          acceptedChange
        )
      } else {
        await this.assertAgentCannotMutateCompanyMasterPlan(trx, tenantId, noteId, actorContext)
      }

      if (existing.status === 'deleted' || existing.deleted_at) {
        throw new NotFoundError('Note')
      }

      if (!existing.current_asset_id || !existing.current_asset_version_id) {
        throw new OperationError('Note is missing DAM content pointers', 'INVALID_STATE', 500)
      }

      if (
        options?.expectedCurrentAssetVersionId &&
        existing.current_asset_version_id !== options.expectedCurrentAssetVersionId
      ) {
        throw new OperationError(
          'Note was modified by another request. Please refresh and retry.',
          'CONFLICT',
          409
        )
      }

      const now = new Date()

      const currentAssetVersion = await trx
        .selectFrom('asset_versions')
        .select(['id', 'checksum'])
        .where('id', '=', existing.current_asset_version_id)
        .executeTakeFirst()

      if (!currentAssetVersion) {
        throw new OperationError('Current note asset version not found', 'INVALID_STATE', 500)
      }

      if (currentAssetVersion.checksum === checksum) {
        return { noChanges: true as const }
      }

      const versionAgg = await trx
        .selectFrom('note_versions')
        .select((eb) => eb.fn.max<number>('version_number').as('max_note_version'))
        .where('tenant_id', '=', tenantId)
        .where('note_id', '=', noteId)
        .executeTakeFirstOrThrow()

      const assetAgg = await trx
        .selectFrom('asset_versions')
        .select((eb) => eb.fn.max<number>('version_number').as('max_asset_version'))
        .where('asset_id', '=', existing.current_asset_id)
        .where('deleted_at', 'is', null)
        .executeTakeFirstOrThrow()

      const nextAssetVersion = Number(assetAgg.max_asset_version || 0) + 1
      const newAssetVersionId = randomUUID()
      const storagePath = storagePathForNote(tenantId, noteId, nextAssetVersion)

      const lastCheckpoint = await trx
        .selectFrom('note_versions as nv')
        .leftJoin('asset_text as at', 'at.asset_version_id', 'nv.asset_version_id')
        .select(['nv.created_at', 'at.text_plain'])
        .where('nv.tenant_id', '=', tenantId)
        .where('nv.note_id', '=', noteId)
        .orderBy('nv.version_number', 'desc')
        .limit(1)
        .executeTakeFirst()

      const shouldCheckpoint = shouldCreateCheckpointVersion({
        now,
        markdown,
        lastCheckpointAt: lastCheckpoint?.created_at || null,
        lastCheckpointText: lastCheckpoint?.text_plain || '',
      })

      const nextNoteVersion = Number(versionAgg.max_note_version || 0) + (shouldCheckpoint ? 1 : 0)

      await trx
        .insertInto('asset_versions')
        .values({
          id: newAssetVersionId,
          asset_id: existing.current_asset_id,
          version_number: nextAssetVersion,
          storage_bucket: ASSET_BUCKET,
          storage_path: storagePath,
          filename: NOTE_FILENAME,
          mime: 'text/markdown',
          size_bytes: sizeBytes,
          checksum,
          metadata: {
            note_id: noteId,
            source: 'notes',
          },
          status: 'uploading',
          created_by: context.actorId,
          created_at: now,
          updated_at: now,
        })
        .execute()

      return {
        noChanges: false as const,
        now,
        previousAssetVersionId: existing.current_asset_version_id,
        currentAssetId: existing.current_asset_id,
        nextAssetVersion,
        nextNoteVersion,
        shouldCheckpoint,
        newAssetVersionId,
        storagePath,
      }
    })

    if (plan.noChanges) {
      const note = await this.getByIdInternal(tenantId, noteId, true, noteReader(actorContext))
      await preparedObjectRegistrationService.registerNoteById(tenantId, noteId)
      return note
    }

    try {
      await this.uploadMarkdown(plan.storagePath, markdown)
    } catch (error) {
      await this.db
        .updateTable('asset_versions')
        .set({
          status: 'failed',
          updated_at: new Date(),
        })
        .where('id', '=', plan.newAssetVersionId)
        .execute()
      throw error
    }

    try {
      await this.db.transaction().execute(async (trx) => {
        const existing = await trx
          .selectFrom('notes')
          .selectAll()
          .where('tenant_id', '=', tenantId)
          .where('id', '=', noteId)
          .forUpdate()
          .executeTakeFirst()

        if (!existing) {
          throw new NotFoundError('Note')
        }

        if (acceptedChange) {
          await this.assertAcceptedCompanyMasterPlanChange(
            trx,
            tenantId,
            options!.acceptedCompanyMasterPlanProposalId!,
            acceptedChange
          )
        } else {
          await this.assertAgentCannotMutateCompanyMasterPlan(trx, tenantId, noteId, actorContext)
        }

        if (existing.current_asset_version_id !== plan.previousAssetVersionId) {
          throw new OperationError(
            'Note was modified by another request. Please refresh and retry.',
            'CONFLICT',
            409
          )
        }

        await trx
          .updateTable('asset_versions')
          .set({
            size_bytes: sizeBytes,
            checksum,
            status: 'ready',
            updated_at: new Date(),
          })
          .where('id', '=', plan.newAssetVersionId)
          .execute()

        await trx
          .insertInto('asset_text')
          .values({
            asset_version_id: plan.newAssetVersionId,
            text_plain: markdown,
            text_source: 'md',
            confidence: 1,
            created_at: new Date(),
            updated_at: new Date(),
          })
          .onConflict((oc) =>
            oc.column('asset_version_id').doUpdateSet({
              text_plain: markdown,
              text_source: 'md',
              confidence: 1,
              updated_at: new Date(),
            })
          )
          .execute()

        const updated = await trx
          .updateTable('notes')
          .set({
            current_asset_version_id: plan.newAssetVersionId,
            preview_text: previewText,
            word_count: wordCount,
            updated_at: new Date(),
          })
          .where('tenant_id', '=', tenantId)
          .where('id', '=', noteId)
          .where('current_asset_version_id', '=', plan.previousAssetVersionId)
          .returningAll()
          .executeTakeFirst()

        if (!updated) {
          throw new OperationError(
            'Note was modified by another request. Please refresh and retry.',
            'CONFLICT',
            409
          )
        }

        await trx
          .updateTable('assets')
          .set({
            current_version: plan.nextAssetVersion,
            status: 'ready',
            mime: 'text/markdown',
            size_bytes: sizeBytes,
            original_filename: NOTE_FILENAME,
            updated_at: new Date(),
          })
          .where('id', '=', plan.currentAssetId)
          .execute()

        const nextNoteVersionRowId = plan.shouldCheckpoint ? randomUUID() : null

        if (plan.shouldCheckpoint) {
          await trx
            .insertInto('note_versions')
            .values({
              id: nextNoteVersionRowId!,
              tenant_id: tenantId,
              note_id: noteId,
              asset_version_id: plan.newAssetVersionId,
              version_number: plan.nextNoteVersion,
              ...((await this.supportsCheckpointColumns(trx))
                ? {
                    is_checkpoint: false,
                    checkpoint_label: null,
                    checkpoint_note: null,
                  }
                : {}),
              created_by: context.actorId,
              created_at: new Date(),
            })
            .execute()
        }

        await trx
          .insertInto('asset_audit_log')
          .values([
            {
              id: randomUUID(),
              asset_id: plan.currentAssetId,
              asset_version_id: plan.newAssetVersionId,
              tenant_id: tenantId,
              action: 'version_create',
              actor_id: context.actorId,
              actor_type: toAssetAuditActorType(context.actorType),
              metadata: {
                source: 'notes',
                note_id: noteId,
                checkpoint_version_number: plan.shouldCheckpoint ? plan.nextNoteVersion : null,
                checkpoint_created: plan.shouldCheckpoint,
                asset_version_number: plan.nextAssetVersion,
              },
              created_at: plan.now,
            },
            {
              id: randomUUID(),
              asset_id: plan.currentAssetId,
              asset_version_id: plan.newAssetVersionId,
              tenant_id: tenantId,
              action: 'upload_finalize',
              actor_id: context.actorId,
              actor_type: toAssetAuditActorType(context.actorType),
              metadata: {
                source: 'notes',
                note_id: noteId,
                size_bytes: sizeBytes,
              },
              created_at: plan.now,
            },
          ])
          .execute()

        await auditLogService.logMutation(trx, context, {
          action: 'update',
          entityType: 'note',
          entityId: noteId,
          revisions: [
            {
              tableName: 'notes',
              recordPk: noteId,
              op: 'U',
              before: existing as unknown as Record<string, unknown>,
              after: updated as unknown as Record<string, unknown>,
            },
            ...(plan.shouldCheckpoint
              ? [
                  {
                    tableName: 'note_versions',
                    recordPk: nextNoteVersionRowId!,
                    op: 'I' as const,
                    after: {
                      note_id: noteId,
                      asset_version_id: plan.newAssetVersionId,
                      version_number: plan.nextNoteVersion,
                    },
                  },
                ]
              : []),
          ],
        })
      })
    } catch (error) {
      await this.db
        .updateTable('asset_versions')
        .set({
          status: 'failed',
          updated_at: new Date(),
        })
        .where('id', '=', plan.newAssetVersionId)
        .execute()
      await this.removeMarkdown(plan.storagePath)
      throw error
    }

    const note = await this.getByIdInternal(tenantId, noteId, true, noteReader(actorContext))
    await preparedObjectRegistrationService.registerNoteById(tenantId, noteId)
    return note
  }

  async addLinks(
    tenantId: string,
    noteId: string,
    linksInput: NoteLinkInput[],
    actorContext?: RequestActorContext
  ): Promise<any> {
    const normalizedLinks = this.normalizeLinks(linksInput, actorContext?.actorType || 'user')
    if (normalizedLinks.length === 0) {
      return this.getByIdInternal(tenantId, noteId, true, noteReader(actorContext))
    }

    await this.db.transaction().execute(async (trx) => {
      const note = await trx
        .selectFrom('notes')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('id', '=', noteId)
        .executeTakeFirst()

      if (!note) {
        throw new NotFoundError('Note')
      }

      const context = resolveMutationContext(tenantId, actorContext)
      const now = new Date()
      await assertReadableNoteTargets(trx, tenantId, normalizedLinks, actorContext)
      const insertedLinks: NoteLinkRow[] = []

      for (const link of normalizedLinks) {
        const inserted = await trx
          .insertInto('note_links')
          .values({
            id: randomUUID(),
            tenant_id: tenantId,
            note_id: noteId,
            entity_type: link.entity_type,
            entity_id: link.entity_id,
            link_type: link.link_type,
            created_by: link.created_by,
            confidence_score: link.confidence_score,
            created_at: now,
          })
          .onConflict((oc) =>
            oc
              .columns(['tenant_id', 'note_id', 'entity_type', 'entity_id', 'link_type'])
              .doNothing()
          )
          .returningAll()
          .executeTakeFirst()

        if (inserted) {
          insertedLinks.push(inserted as unknown as NoteLinkRow)
        }
      }

      // Bump updated_at only when a link was actually added: a duplicate-only submission must
      // not present the note as modified (it would jump to the top of updated_at sorts and
      // leave a timestamp change with no audit trail).
      let updated: any = note
      if (insertedLinks.length > 0) {
        updated = await trx
          .updateTable('notes')
          .set({ updated_at: now })
          .where('tenant_id', '=', tenantId)
          .where('id', '=', noteId)
          .returningAll()
          .executeTakeFirstOrThrow()
      }

      if (insertedLinks.length > 0) {
        await auditLogService.logMutation(trx, context, {
          action: 'update',
          entityType: 'note',
          entityId: noteId,
          revisions: [
            {
              tableName: 'notes',
              recordPk: noteId,
              op: 'U',
              before: note as unknown as Record<string, unknown>,
              after: updated as unknown as Record<string, unknown>,
            },
            ...insertedLinks.map((link) => ({
              tableName: 'note_links',
              recordPk: link.id,
              op: 'I' as const,
              after: link as unknown as Record<string, unknown>,
            })),
          ],
        })
      }
    })

    const note = await this.getByIdInternal(tenantId, noteId, true, noteReader(actorContext))
    await preparedObjectRegistrationService.registerNoteById(tenantId, noteId)
    return note
  }

  async removeLink(
    tenantId: string,
    noteId: string,
    linkId: string,
    actorContext?: RequestActorContext
  ): Promise<any> {
    await this.db.transaction().execute(async (trx) => {
      const note = await trx
        .selectFrom('notes')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('id', '=', noteId)
        .executeTakeFirst()

      if (!note) {
        throw new NotFoundError('Note')
      }

      const link = await trx
        .selectFrom('note_links')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('note_id', '=', noteId)
        .where('id', '=', linkId)
        .where(readableNoteLink('note_links', tenantId, noteReader(actorContext)))
        .executeTakeFirst()

      if (!link) {
        throw new NotFoundError('Note link')
      }

      const context = resolveMutationContext(tenantId, actorContext)
      const now = new Date()

      const removed = await trx
        .deleteFrom('note_links')
        .where('tenant_id', '=', tenantId)
        .where('note_id', '=', noteId)
        .where('id', '=', linkId)
        .where(readableNoteLink('note_links', tenantId, noteReader(actorContext)))
        .returningAll()
        .executeTakeFirst()

      if (!removed) {
        throw new NotFoundError('Note link')
      }

      const updated = await trx
        .updateTable('notes')
        .set({ updated_at: now })
        .where('tenant_id', '=', tenantId)
        .where('id', '=', noteId)
        .returningAll()
        .executeTakeFirstOrThrow()

      await auditLogService.logMutation(trx, context, {
        action: 'update',
        entityType: 'note',
        entityId: noteId,
        revisions: [
          {
            tableName: 'notes',
            recordPk: noteId,
            op: 'U',
            before: note as unknown as Record<string, unknown>,
            after: updated as unknown as Record<string, unknown>,
          },
          {
            tableName: 'note_links',
            recordPk: linkId,
            op: 'D',
            before: link as unknown as Record<string, unknown>,
          },
        ],
      })
    })

    const note = await this.getByIdInternal(tenantId, noteId, true, noteReader(actorContext))
    await preparedObjectRegistrationService.registerNoteById(tenantId, noteId)
    return note
  }

  async restoreVersion(
    tenantId: string,
    noteId: string,
    versionNumber: number,
    actorContext?: RequestActorContext
  ): Promise<any> {
    await this.db.transaction().execute(async (trx) => {
      const hasCheckpointColumns = await this.supportsCheckpointColumns(trx)
      const note = await trx
        .selectFrom('notes')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('id', '=', noteId)
        .forUpdate()
        .executeTakeFirst()

      if (!note) {
        throw new NotFoundError('Note')
      }

      await this.assertAgentCannotMutateCompanyMasterPlan(trx, tenantId, noteId, actorContext)

      if (note.status === 'deleted' || note.deleted_at) {
        throw new NotFoundError('Note')
      }

      if (!note.current_asset_id) {
        throw new OperationError('Note is missing DAM asset pointer', 'INVALID_STATE', 500)
      }

      const targetVersion = await trx
        .selectFrom('note_versions as nv')
        .innerJoin('asset_versions as av', 'av.id', 'nv.asset_version_id')
        .leftJoin('asset_text as at', 'at.asset_version_id', 'av.id')
        .select([
          'nv.version_number',
          'nv.asset_version_id',
          'av.version_number as asset_version_number',
          'av.mime',
          'av.size_bytes',
          'av.storage_bucket',
          'av.storage_path',
          'at.text_plain',
        ])
        .where('nv.tenant_id', '=', tenantId)
        .where('nv.note_id', '=', noteId)
        .where('nv.version_number', '=', versionNumber)
        .executeTakeFirst()

      if (!targetVersion) {
        throw new NotFoundError('Note version')
      }

      let content = targetVersion.text_plain
      if (content === null || content === undefined) {
        content = await this.downloadMarkdown(
          targetVersion.storage_bucket,
          targetVersion.storage_path
        )
      }
      if (!content) {
        throw new OperationError(
          'Version content is unavailable in both the text index and storage',
          'INVALID_STATE',
          500
        )
      }
      const previewText = computePreview(content)
      const wordCount = computeWordCount(content)
      const context = resolveMutationContext(tenantId, actorContext)
      const now = new Date()

      const updated = await trx
        .updateTable('notes')
        .set({
          current_asset_version_id: targetVersion.asset_version_id,
          preview_text: previewText,
          word_count: wordCount,
          updated_at: now,
        })
        .where('tenant_id', '=', tenantId)
        .where('id', '=', noteId)
        .returningAll()
        .executeTakeFirstOrThrow()

      await trx
        .updateTable('assets')
        .set({
          current_version: targetVersion.asset_version_number,
          mime: targetVersion.mime || 'text/markdown',
          size_bytes: targetVersion.size_bytes,
          status: 'ready',
          updated_at: now,
        })
        .where('id', '=', note.current_asset_id)
        .execute()

      let restoreCheckpointId: string | null = null
      let restoreCheckpointNumber: number | null = null
      if (hasCheckpointColumns) {
        const versionAgg = await trx
          .selectFrom('note_versions')
          .select((eb) => eb.fn.max<number>('version_number').as('max_note_version'))
          .where('tenant_id', '=', tenantId)
          .where('note_id', '=', noteId)
          .executeTakeFirstOrThrow()

        restoreCheckpointNumber = Number(versionAgg.max_note_version || 0) + 1
        restoreCheckpointId = randomUUID()

        await trx
          .insertInto('note_versions')
          .values({
            id: restoreCheckpointId,
            tenant_id: tenantId,
            note_id: noteId,
            asset_version_id: targetVersion.asset_version_id,
            version_number: restoreCheckpointNumber,
            is_checkpoint: true,
            checkpoint_label: `Restored Version ${versionNumber}`,
            checkpoint_note: null,
            created_by: context.actorId,
            created_at: now,
          })
          .execute()
      }

      await auditLogService.logMutation(trx, context, {
        action: 'restore',
        entityType: 'note',
        entityId: noteId,
        revisions: [
          {
            tableName: 'notes',
            recordPk: noteId,
            op: 'U',
            before: note as unknown as Record<string, unknown>,
            after: updated as unknown as Record<string, unknown>,
          },
          ...(restoreCheckpointId
            ? [
                {
                  tableName: 'note_versions',
                  recordPk: restoreCheckpointId,
                  op: 'I' as const,
                  after: {
                    note_id: noteId,
                    asset_version_id: targetVersion.asset_version_id,
                    version_number: restoreCheckpointNumber,
                    is_checkpoint: true,
                    checkpoint_label: `Restored Version ${versionNumber}`,
                  },
                },
              ]
            : []),
        ],
      })
    })

    const note = await this.getByIdInternal(tenantId, noteId, true, noteReader(actorContext))
    await preparedObjectRegistrationService.registerNoteById(tenantId, noteId)
    return note
  }

  async createCheckpoint(
    tenantId: string,
    noteId: string,
    input: CreateCheckpointInput,
    actorContext?: RequestActorContext
  ): Promise<any> {
    const label = String(input.label || '')
      .trim()
      .slice(0, 120)
    const note = input.note ? String(input.note).trim().slice(0, 2000) : null
    const sourceVersionNumber =
      typeof input.versionNumber === 'number' && input.versionNumber > 0
        ? input.versionNumber
        : null
    if (!label) {
      throw new OperationError('Checkpoint label is required', 'VALIDATION_ERROR', 400)
    }

    await this.db.transaction().execute(async (trx) => {
      const hasCheckpointColumns = await this.supportsCheckpointColumns(trx)
      if (!hasCheckpointColumns) {
        throw new OperationError(
          'Checkpoint columns are missing. Run latest migrations and retry.',
          'SCHEMA_OUTDATED',
          409
        )
      }

      const existing = await trx
        .selectFrom('notes')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('id', '=', noteId)
        .forUpdate()
        .executeTakeFirst()

      if (!existing) {
        throw new NotFoundError('Note')
      }

      if (!existing.current_asset_version_id) {
        throw new OperationError('Note is missing DAM content pointers', 'INVALID_STATE', 500)
      }

      const targetVersion =
        sourceVersionNumber !== null
          ? await trx
              .selectFrom('note_versions')
              .select(['asset_version_id', 'version_number'])
              .where('tenant_id', '=', tenantId)
              .where('note_id', '=', noteId)
              .where('version_number', '=', sourceVersionNumber)
              .executeTakeFirst()
          : null

      if (sourceVersionNumber !== null && !targetVersion) {
        throw new NotFoundError('Note version')
      }

      const context = resolveMutationContext(tenantId, actorContext)
      const now = new Date()
      const versionAgg = await trx
        .selectFrom('note_versions')
        .select((eb) => eb.fn.max<number>('version_number').as('max_note_version'))
        .where('tenant_id', '=', tenantId)
        .where('note_id', '=', noteId)
        .executeTakeFirstOrThrow()
      const nextNoteVersion = Number(versionAgg.max_note_version || 0) + 1
      const checkpointId = randomUUID()

      await trx
        .insertInto('note_versions')
        .values({
          id: checkpointId,
          tenant_id: tenantId,
          note_id: noteId,
          asset_version_id: targetVersion?.asset_version_id || existing.current_asset_version_id,
          version_number: nextNoteVersion,
          ...{
            is_checkpoint: true,
            checkpoint_label: label,
            checkpoint_note: note,
          },
          created_by: context.actorId,
          created_at: now,
        })
        .execute()

      await trx
        .updateTable('notes')
        .set({ updated_at: now })
        .where('tenant_id', '=', tenantId)
        .where('id', '=', noteId)
        .execute()

      await auditLogService.logMutation(trx, context, {
        action: 'update',
        entityType: 'note',
        entityId: noteId,
        revisions: [
          {
            tableName: 'note_versions',
            recordPk: checkpointId,
            op: 'I',
            after: {
              note_id: noteId,
              asset_version_id:
                targetVersion?.asset_version_id || existing.current_asset_version_id,
              version_number: nextNoteVersion,
              is_checkpoint: true,
              checkpoint_label: label,
              checkpoint_note: note,
            },
          },
        ],
      })
    })

    await preparedObjectRegistrationService.registerNoteById(tenantId, noteId)
    return this.getByIdInternal(tenantId, noteId, true, noteReader(actorContext))
  }

  private normalizeLinks(
    links: NoteLinkInput[],
    defaultCreatedBy: ActorType
  ): Array<{
    entity_type: string
    entity_id: string
    link_type: NoteLinkType
    created_by: NoteLinkCreatedBy
    confidence_score: number | null
  }> {
    const dedupe = new Set<string>()
    const normalized: Array<{
      entity_type: string
      entity_id: string
      link_type: NoteLinkType
      created_by: NoteLinkCreatedBy
      confidence_score: number | null
    }> = []

    for (const link of links) {
      const entityType = String(link.entity_type || '').trim()
      const entityId = String(link.entity_id || '').trim()
      if (!entityType || !entityId) {
        continue
      }

      // Route schemas already constrain these, but normalizeLinks is also reached from AI
      // tool paths that bypass Zod. Reject unknown types loudly instead of storing links that
      // no reader can ever resolve.
      if (!ALLOWED_LINK_ENTITY_TYPES.has(entityType)) {
        throw new ValidationError(`Unsupported note link entity_type: ${entityType}`)
      }

      const linkType = (link.link_type || 'related') as NoteLinkType
      if (!ALLOWED_LINK_TYPES.has(linkType)) {
        throw new ValidationError(`Unsupported note link_type: ${String(link.link_type)}`)
      }
      const createdBy = (link.created_by || defaultCreatedBy) as NoteLinkCreatedBy
      const confidence = toSafeConfidence(link.confidence_score)
      const key = `${entityType}:${entityId}:${linkType}`
      if (dedupe.has(key)) {
        continue
      }
      dedupe.add(key)
      normalized.push({
        entity_type: entityType,
        entity_id: entityId,
        link_type: linkType,
        created_by: createdBy,
        confidence_score: confidence,
      })
    }

    return normalized
  }

  private async ensureBucketExists(): Promise<void> {
    // Bounded positive cache: a bucket deleted or renamed externally must become visible
    // again without a process restart, so re-verify periodically instead of forever.
    if (this.bucketEnsuredAt && Date.now() - this.bucketEnsuredAt < 10 * 60 * 1000) {
      return
    }

    const supabase = getSupabaseServiceClient()
    const { data, error } = await supabase.storage.listBuckets()
    if (error) {
      throw new Error(`Failed to list storage buckets: ${error.message}`)
    }

    const exists = (data || []).some((bucket: any) => bucket.name === ASSET_BUCKET)
    if (!exists) {
      const { error: createError } = await supabase.storage.createBucket(ASSET_BUCKET, {
        fileSizeLimit: '50MB',
        public: false,
      })
      if (createError) {
        throw new Error(`Failed to create storage bucket "${ASSET_BUCKET}": ${createError.message}`)
      }
    }

    this.bucketEnsuredAt = Date.now()
  }

  private async uploadMarkdown(storagePath: string, markdown: string): Promise<void> {
    const supabase = getSupabaseServiceClient()
    const content = Buffer.from(markdown, 'utf8')
    const upload = await supabase.storage.from(ASSET_BUCKET).upload(storagePath, content, {
      contentType: 'text/markdown; charset=utf-8',
      upsert: true,
    })

    if (upload.error) {
      throw new Error(upload.error.message || 'Failed to upload markdown')
    }
  }

  private async removeMarkdown(storagePath: string): Promise<void> {
    const supabase = getSupabaseServiceClient()
    const removal = await supabase.storage.from(ASSET_BUCKET).remove([storagePath])
    if (removal.error) {
      return
    }
  }

  private async downloadMarkdown(bucket: string, storagePath: string): Promise<string> {
    const supabase = getSupabaseServiceClient()
    const download = await supabase.storage.from(bucket).download(storagePath)
    if (download.error || !download.data) {
      throw new Error(download.error?.message || 'Failed to download markdown content')
    }

    if (typeof (download.data as any).text === 'function') {
      return (await (download.data as any).text()) as string
    }

    const arrayBuffer = await download.data.arrayBuffer()
    return Buffer.from(arrayBuffer).toString('utf8')
  }

  private async ensureNoteFolderExists(
    trx: any,
    tenantId: string,
    folderId: string
  ): Promise<void> {
    const folder = await trx
      .selectFrom('note_folder')
      .select(['id'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', folderId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst()

    if (!folder) {
      throw new NotFoundError('Note folder')
    }
  }

  private async ensureNotesDamFolder(trx: any, tenantId: string, actorId: string): Promise<string> {
    const existing = await trx
      .selectFrom('asset_folders')
      .select(['id'])
      .where('tenant_id', '=', tenantId)
      .where('parent_id', 'is', null)
      .where('deleted_at', 'is', null)
      .where(sql<boolean>`lower(name) = lower(${NOTES_FOLDER_NAME})`)
      .executeTakeFirst()

    if (existing) {
      return existing.id
    }

    try {
      const inserted = await trx
        .insertInto('asset_folders')
        .values({
          tenant_id: tenantId,
          parent_id: null,
          name: NOTES_FOLDER_NAME,
          created_by: actorId,
          created_at: new Date(),
          updated_at: new Date(),
        })
        .returning(['id'])
        .executeTakeFirstOrThrow()

      return inserted.id
    } catch {
      const retry = await trx
        .selectFrom('asset_folders')
        .select(['id'])
        .where('tenant_id', '=', tenantId)
        .where('parent_id', 'is', null)
        .where('deleted_at', 'is', null)
        .where(sql<boolean>`lower(name) = lower(${NOTES_FOLDER_NAME})`)
        .executeTakeFirst()

      if (!retry) {
        throw new OperationError('Failed to resolve DAM notes folder', 'DAM_FOLDER_ERROR', 500)
      }
      return retry.id
    }
  }
}

export const noteService = new NoteService()
