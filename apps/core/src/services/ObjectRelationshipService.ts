import { randomUUID } from 'node:crypto'

import { sql, type Kysely, type Transaction } from 'kysely'
import type { ActivityDestinationType } from '@sara/contracts'
import { getDatabase, type Database, type ObjectRelationshipsTable } from '../config/database'
import { activityEventService, type ActivityActorType } from './ActivityEventService'
import { ActivityDestinationResolver } from './ActivityDestinationResolver'

type DbExecutor = Kysely<Database> | Transaction<Database>

type GraphObjectVisibilityInput = {
  tenantId: string
  workspaceId: string
  userId: string
  objectType: string
  objectId: string
}

type GraphObjectVisibility = (input: GraphObjectVisibilityInput) => Promise<boolean>

const destinationResolverObjectTypes = new Set<ActivityDestinationType>([
  'task',
  'note',
  'contact',
  'company',
  'initiative',
])

const allowedObjectTypes = new Set([
  'initiative',
  'goal',
  'milestone',
  'task',
  'todo',
  'sprint',
  'habit',
  'calendar_event',
  'email',
  'contact',
  'company',
  'document',
  'note',
  'decision',
  'blocker',
  'open_loop',
  'reminder',
  'draft',
  'automation',
  'sara_suggestion',
  'permission_request',
  'tool_execution',
  // Project management: a Thema, and an archived development card (`converted_to` its successor).
  // The database checks that both ends exist in the tenant.
  'work_topic',
  'dev_card',
  // A rule or decision in SARA's knowledge that applies to a Thema (`references`).
  'atomic_unit',
])

const allowedRelationshipTypes = new Set([
  'belongs_to',
  'created_from',
  'converted_to',
  'relates_to',
  'blocks',
  'resolves',
  'advances',
  'waiting_for',
  'assigned_to',
  'owned_by',
  'mentioned_in',
  'discussed_in',
  'prepared_by',
  'executed_by',
  'generated',
  'references',
  'supersedes',
])

const allowedSources = new Set([
  'user_action',
  'system_rule',
  'backend_lifecycle',
  'sara_ai_inference',
  'tool_execution',
  'import',
  'integration',
  'migration',
])

function jsonb(value: unknown) {
  return sql`CAST(${JSON.stringify(value ?? {})} AS jsonb)`
}

const graphRelationshipColumns = [
  'id',
  'tenant_id',
  'workspace_id',
  'user_id',
  'hat_id',
  'source_object_type',
  'source_object_id',
  'relationship_type',
  'target_object_type',
  'target_object_id',
  'confidence',
  'source',
  'confirmed_by_user',
  'created_by_actor_type',
  'created_by_user_id',
  'created_at',
  'updated_at',
  'deleted_at',
] as const

type GraphRelationshipRow = Omit<ObjectRelationshipsTable, 'metadata'>

export interface CreateObjectRelationshipInput {
  tenantId: string
  workspaceId?: string
  userId?: string | null
  hatId?: string | null
  sourceObjectType: string
  sourceObjectId: string
  relationshipType: string
  targetObjectType: string
  targetObjectId: string
  confidence?: number
  source: string
  confirmedByUser?: boolean
  createdByActorType: ActivityActorType | 'human_user' | 'sara_ai' | 'system'
  createdByUserId?: string | null
  metadata?: Record<string, unknown>
}

export class ObjectRelationshipService {
  private readonly destinationResolver: ActivityDestinationResolver
  private readonly isGraphObjectVisible: GraphObjectVisibility

  constructor(
    private readonly db: Kysely<Database> = getDatabase(),
    graphObjectVisibility?: GraphObjectVisibility
  ) {
    this.destinationResolver = new ActivityDestinationResolver(db)
    this.isGraphObjectVisible =
      graphObjectVisibility ?? ((input) => this.resolveGraphObjectVisibility(input))
  }

  private async resolveGraphObjectVisibility(input: GraphObjectVisibilityInput) {
    if (input.workspaceId !== input.tenantId) return false

    if (destinationResolverObjectTypes.has(input.objectType as ActivityDestinationType)) {
      try {
        return Boolean(
          await this.destinationResolver.resolve({
            tenantId: input.tenantId,
            userId: input.userId,
            objectType: input.objectType as ActivityDestinationType,
            objectId: input.objectId,
          })
        )
      } catch {
        return false
      }
    }

    if (input.objectType === 'calendar_event') {
      try {
        const { calendarService } = await import('./CalendarService')
        await calendarService.getById(input.tenantId, input.userId, input.objectId)
        return true
      } catch {
        return false
      }
    }

    if (input.objectType === 'sprint') {
      try {
        const sprint = await this.db
          .selectFrom('sprint')
          .select('id')
          .where('tenant_id', '=', input.tenantId)
          .where('workspace_id', '=', input.workspaceId)
          .where('id', '=', input.objectId)
          .where('deleted_at', 'is', null)
          .executeTakeFirst()
        return Boolean(sprint)
      } catch {
        return false
      }
    }

    return false
  }

  private validate(input: CreateObjectRelationshipInput) {
    if (!allowedObjectTypes.has(input.sourceObjectType)) {
      throw new Error(`Unsupported source_object_type: ${input.sourceObjectType}`)
    }
    if (!allowedObjectTypes.has(input.targetObjectType)) {
      throw new Error(`Unsupported target_object_type: ${input.targetObjectType}`)
    }
    if (!allowedRelationshipTypes.has(input.relationshipType)) {
      throw new Error(`Unsupported relationship_type: ${input.relationshipType}`)
    }
    if (!allowedSources.has(input.source)) {
      throw new Error(`Unsupported relationship source: ${input.source}`)
    }
    const confidence = input.confidence ?? 1
    if (confidence < 0 || confidence > 1) {
      throw new Error('Relationship confidence must be between 0 and 1')
    }
    if (
      input.relationshipType !== 'references' &&
      input.sourceObjectType === input.targetObjectType &&
      input.sourceObjectId === input.targetObjectId
    ) {
      throw new Error('Self relationships are only allowed for relationship_type=references')
    }
  }

  async createRelationship(input: CreateObjectRelationshipInput, executor: DbExecutor = this.db) {
    this.validate(input)
    const workspaceId = input.workspaceId ?? input.tenantId
    const now = new Date()

    const row = await executor
      .insertInto('object_relationships')
      .values({
        id: randomUUID(),
        tenant_id: input.tenantId,
        workspace_id: workspaceId,
        user_id: input.userId ?? null,
        hat_id: input.hatId ?? null,
        source_object_type: input.sourceObjectType,
        source_object_id: input.sourceObjectId,
        relationship_type: input.relationshipType,
        target_object_type: input.targetObjectType,
        target_object_id: input.targetObjectId,
        confidence: input.confidence ?? 1,
        source: input.source,
        confirmed_by_user: input.confirmedByUser ?? false,
        created_by_actor_type: input.createdByActorType,
        created_by_user_id: input.createdByUserId ?? null,
        metadata: jsonb(input.metadata ?? {}) as any,
        created_at: now,
        updated_at: now,
        deleted_at: null,
      })
      .onConflict((oc) =>
        oc
          .columns([
            'tenant_id',
            'workspace_id',
            'source_object_type',
            'source_object_id',
            'relationship_type',
            'target_object_type',
            'target_object_id',
          ])
          .where('deleted_at', 'is', null)
          .doUpdateSet({
            confidence: input.confidence ?? 1,
            source: input.source,
            confirmed_by_user: input.confirmedByUser ?? false,
            metadata: jsonb(input.metadata ?? {}) as any,
            updated_at: now,
          })
      )
      .returningAll()
      .executeTakeFirstOrThrow()

    await activityEventService.emitObjectLifecycleEventBestEffort(
      {
        eventType: 'object.linked',
        tenantId: input.tenantId,
        workspaceId,
        userId: input.userId ?? null,
        hatId: input.hatId ?? null,
        actorType:
          input.createdByActorType === 'sara_ai' || input.createdByActorType === 'human_user'
            ? input.createdByActorType
            : 'system',
        objectType: input.sourceObjectType,
        objectId: input.sourceObjectId,
        parentObjectType: input.targetObjectType,
        parentObjectId: input.targetObjectId,
        action: 'linked',
        result: 'success',
        metadata: {
          relationship_id: row.id,
          source_object_type: input.sourceObjectType,
          source_object_id: input.sourceObjectId,
          relationship_type: input.relationshipType,
          target_object_type: input.targetObjectType,
          target_object_id: input.targetObjectId,
          confidence: Number(row.confidence),
          relationship_source: input.source,
          confirmed_by_user: row.confirmed_by_user,
        },
      },
      executor
    )

    return row
  }

  async createRelationshipsBatch(inputs: CreateObjectRelationshipInput[]) {
    const rows = []
    for (const input of inputs) {
      rows.push(await this.createRelationship(input))
    }
    return rows
  }

  async deleteRelationship(input: {
    tenantId: string
    relationshipId: string
    userId?: string | null
    reason?: string
  }) {
    const now = new Date()
    const row = await this.db
      .updateTable('object_relationships')
      .set({ deleted_at: now, updated_at: now })
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.relationshipId)
      .where('deleted_at', 'is', null)
      .returningAll()
      .executeTakeFirst()

    if (!row) return null

    await activityEventService.emitObjectLifecycleEventBestEffort({
      eventType: 'object.unlinked',
      tenantId: row.tenant_id,
      workspaceId: row.workspace_id,
      userId: input.userId ?? row.user_id,
      hatId: row.hat_id,
      actorType: input.userId ? 'human_user' : 'system',
      objectType: row.source_object_type,
      objectId: row.source_object_id,
      parentObjectType: row.target_object_type,
      parentObjectId: row.target_object_id,
      action: 'unlinked',
      result: 'success',
      metadata: {
        relationship_id: row.id,
        source_object_type: row.source_object_type,
        source_object_id: row.source_object_id,
        relationship_type: row.relationship_type,
        target_object_type: row.target_object_type,
        target_object_id: row.target_object_id,
        reason: input.reason ?? 'removed',
      },
    })

    return row
  }

  private projectGraphRelationship(row: GraphRelationshipRow) {
    return {
      ...row,
      // Relationship metadata is write-time/internal context, not a public graph contract.
      metadata: {},
    }
  }

  private async filterVisibleGraphRelationships(
    tenantId: string,
    userId: string,
    objectType: string,
    objectId: string,
    workspaceId: string,
    rows: GraphRelationshipRow[]
  ) {
    if (workspaceId !== tenantId) return []

    const rootVisible = await this.isGraphObjectVisible({
      tenantId,
      workspaceId,
      userId,
      objectType,
      objectId,
    })
    if (!rootVisible) return []

    const visibleRows: GraphRelationshipRow[] = []
    for (const row of rows) {
      if (
        row.tenant_id !== tenantId ||
        row.workspace_id !== workspaceId ||
        row.deleted_at !== null
      ) {
        continue
      }

      const [sourceVisible, targetVisible] = await Promise.all([
        this.isGraphObjectVisible({
          tenantId,
          workspaceId,
          userId,
          objectType: row.source_object_type,
          objectId: row.source_object_id,
        }),
        this.isGraphObjectVisible({
          tenantId,
          workspaceId,
          userId,
          objectType: row.target_object_type,
          objectId: row.target_object_id,
        }),
      ])

      if (sourceVisible && targetVisible) visibleRows.push(row)
    }

    return visibleRows.map((row) => this.projectGraphRelationship(row))
  }

  async getRelationshipsForObject(
    tenantId: string,
    userId: string,
    objectType: string,
    objectId: string,
    workspaceId = tenantId
  ) {
    if (!tenantId || !userId || !workspaceId || workspaceId !== tenantId) return []

    const rows = await this.db
      .selectFrom('object_relationships')
      .select(graphRelationshipColumns)
      .where('tenant_id', '=', tenantId)
      .where('workspace_id', '=', workspaceId)
      .where('deleted_at', 'is', null)
      .where((eb) =>
        eb.or([
          eb.and([
            eb('source_object_type', '=', objectType),
            eb('source_object_id', '=', objectId),
          ]),
          eb.and([
            eb('target_object_type', '=', objectType),
            eb('target_object_id', '=', objectId),
          ]),
        ])
      )
      .orderBy('created_at', 'desc')
      .execute()

    return this.filterVisibleGraphRelationships(
      tenantId,
      userId,
      objectType,
      objectId,
      workspaceId,
      rows
    )
  }

  async getOutboundRelationships(
    tenantId: string,
    userId: string,
    objectType: string,
    objectId: string,
    workspaceId = tenantId
  ) {
    if (!tenantId || !userId || !workspaceId || workspaceId !== tenantId) return []

    const rows = await this.db
      .selectFrom('object_relationships')
      .select(graphRelationshipColumns)
      .where('tenant_id', '=', tenantId)
      .where('workspace_id', '=', workspaceId)
      .where('source_object_type', '=', objectType)
      .where('source_object_id', '=', objectId)
      .where('deleted_at', 'is', null)
      .orderBy('created_at', 'desc')
      .execute()

    return this.filterVisibleGraphRelationships(
      tenantId,
      userId,
      objectType,
      objectId,
      workspaceId,
      rows
    )
  }

  async getInboundRelationships(
    tenantId: string,
    userId: string,
    objectType: string,
    objectId: string,
    workspaceId = tenantId
  ) {
    if (!tenantId || !userId || !workspaceId || workspaceId !== tenantId) return []

    const rows = await this.db
      .selectFrom('object_relationships')
      .select(graphRelationshipColumns)
      .where('tenant_id', '=', tenantId)
      .where('workspace_id', '=', workspaceId)
      .where('target_object_type', '=', objectType)
      .where('target_object_id', '=', objectId)
      .where('deleted_at', 'is', null)
      .orderBy('created_at', 'desc')
      .execute()

    return this.filterVisibleGraphRelationships(
      tenantId,
      userId,
      objectType,
      objectId,
      workspaceId,
      rows
    )
  }

  async getObjectContextGraph(
    tenantId: string,
    userId: string,
    objectType: string,
    objectId: string,
    depth = 1,
    workspaceId = tenantId
  ) {
    if (!tenantId || !userId || !workspaceId || workspaceId !== tenantId) {
      return { depth: depth <= 1 ? 1 : 2, relationships: [] }
    }

    const first = await this.getRelationshipsForObject(
      tenantId,
      userId,
      objectType,
      objectId,
      workspaceId
    )
    if (depth <= 1) return { depth: 1, relationships: first }

    const seen = new Set(first.map((row) => row.id))
    const related = first.flatMap((row) => [
      { type: row.source_object_type, id: row.source_object_id },
      { type: row.target_object_type, id: row.target_object_id },
    ])
    for (const relatedObject of related) {
      const rows = await this.getRelationshipsForObject(
        tenantId,
        userId,
        relatedObject.type,
        relatedObject.id,
        workspaceId
      )
      for (const row of rows) {
        if (!seen.has(row.id)) {
          first.push(row)
          seen.add(row.id)
        }
      }
    }

    return { depth: 2, relationships: first }
  }
}

export const objectRelationshipService = new ObjectRelationshipService()
