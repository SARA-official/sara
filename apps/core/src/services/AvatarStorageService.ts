import { randomUUID } from 'crypto'
import { getDatabase } from '../config/database'
import { getSupabaseServiceClient } from '../lib/auth'
import { runWithDatabaseTenantContext } from './DatabaseTenantContext'

export type AvatarKind = 'user' | 'contact' | 'agent'

const AVATAR_BUCKET = 'avatars'

interface StoredAvatar {
  bucket: string
  path: string
  contentType: string
  uploadedAt: Date
  url: string
}

interface AvatarRecord {
  bucket: string | null
  path: string | null
  contentType: string | null
}

interface ResolveAvatarInput {
  kind: AvatarKind
  id: string
  tenantId?: string | null
  actorUserId?: string | null
  isPlatformAdmin?: boolean
}

interface ResolvedAvatar {
  bytes: Buffer
  contentType: string
}

function extensionForContentType(contentType: string, fallback = 'webp'): string {
  const normalized = contentType.toLowerCase().split(';')[0]?.trim()
  switch (normalized) {
    case 'image/jpeg':
    case 'image/jpg':
      return 'jpg'
    case 'image/png':
      return 'png'
    case 'image/gif':
      return 'gif'
    case 'image/webp':
      return 'webp'
    default:
      return fallback.replace(/[^a-z0-9]/gi, '') || 'webp'
  }
}

function normalizeContentType(value: string | null | undefined): string {
  const normalized = value?.toLowerCase().split(';')[0]?.trim()
  return normalized?.startsWith('image/') ? normalized : 'image/webp'
}

export function buildProtectedAvatarUrl(kind: AvatarKind, id: string, version?: number): string {
  const base = `/avatar/${kind}/${id}`
  return version ? `${base}?v=${version}` : base
}

export class AvatarStorageService {
  private db = getDatabase() as any

  async storeAvatar(input: {
    kind: AvatarKind
    tenantId: string
    subjectId: string
    bytes: Buffer
    contentType: string
    extension?: string
  }): Promise<StoredAvatar> {
    const contentType = normalizeContentType(input.contentType)
    const extension = input.extension || extensionForContentType(contentType)
    const uploadedAt = new Date()
    const safeSuffix = randomUUID().slice(0, 12)
    const path =
      `tenant/${input.tenantId}/avatars/${input.kind}/${input.subjectId}/` +
      `${uploadedAt.getTime()}-${safeSuffix}.${extension}`

    const supabase = getSupabaseServiceClient()
    const { error } = await supabase.storage.from(AVATAR_BUCKET).upload(path, input.bytes, {
      contentType,
      upsert: true,
      cacheControl: '300',
    })

    if (error) {
      throw new Error(`Failed to store avatar image: ${error.message}`)
    }

    return {
      bucket: AVATAR_BUCKET,
      path,
      contentType,
      uploadedAt,
      url: buildProtectedAvatarUrl(input.kind, input.subjectId, uploadedAt.getTime()),
    }
  }

  async setUserAvatarReference(input: {
    actorUserId: string
    profileId: string
    profileTenantId: string
    userId: string
    avatar: StoredAvatar
    touchUpdatedAt?: boolean
  }): Promise<boolean> {
    if (input.actorUserId !== input.userId || input.profileId !== input.userId) {
      return false
    }

    const values: Record<string, unknown> = {
      avatar_url: input.avatar.url,
      avatar_storage_bucket: input.avatar.bucket,
      avatar_storage_path: input.avatar.path,
      avatar_content_type: input.avatar.contentType,
      avatar_uploaded_at: input.avatar.uploadedAt,
    }
    if (input.touchUpdatedAt !== false) {
      values.updated_at = new Date()
    }

    return runWithDatabaseTenantContext(
      {
        tenantId: input.profileTenantId,
        userId: input.actorUserId,
        tenantRole: 'user',
        isPlatformAdmin: false,
      },
      async () => {
        const updatedProfiles = await this.db
          .updateTable('user_profiles')
          .set(values)
          .where('id', '=', input.profileId)
          .where('tenant_id', '=', input.profileTenantId)
          .where('user_id', '=', input.userId)
          .returning('user_id')
          .execute()

        return updatedProfiles.length === 1
      }
    )
  }

  async clearUserAvatarReference(tenantId: string, userId: string): Promise<void> {
    await this.db
      .updateTable('user_profiles')
      .set({
        avatar_url: null,
        avatar_storage_bucket: null,
        avatar_storage_path: null,
        avatar_content_type: null,
        avatar_uploaded_at: null,
        updated_at: new Date(),
      })
      .where('tenant_id', '=', tenantId)
      .where('user_id', '=', userId)
      .execute()
  }

  async setContactAvatarReference(input: {
    tenantId: string
    contactId: string
    avatar: StoredAvatar
  }): Promise<void> {
    await this.db
      .updateTable('contact')
      .set({
        avatar_url: input.avatar.url,
        avatar_storage_bucket: input.avatar.bucket,
        avatar_storage_path: input.avatar.path,
        avatar_content_type: input.avatar.contentType,
        avatar_uploaded_at: input.avatar.uploadedAt,
      })
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.contactId)
      .execute()
  }

  async clearContactAvatarReference(tenantId: string, contactId: string): Promise<void> {
    await this.db
      .updateTable('contact')
      .set({
        avatar_url: null,
        avatar_storage_bucket: null,
        avatar_storage_path: null,
        avatar_content_type: null,
        avatar_uploaded_at: null,
      })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', contactId)
      .execute()
  }

  async setAgentOverrideAvatarReference(input: {
    tenantId: string
    agentId: string
    avatar: StoredAvatar
  }): Promise<void> {
    await this.db
      .updateTable('agent_user_override')
      .set({
        avatar_override: input.avatar.url,
        avatar_storage_bucket: input.avatar.bucket,
        avatar_storage_path: input.avatar.path,
        avatar_content_type: input.avatar.contentType,
        avatar_uploaded_at: input.avatar.uploadedAt,
      })
      .where('tenant_id', '=', input.tenantId)
      .where('agent_id', '=', input.agentId)
      .execute()
  }

  async resolveAvatar(input: ResolveAvatarInput): Promise<ResolvedAvatar | null> {
    const record = await this.loadAvatarRecord(input)
    if (!record?.path) {
      console.warn('[AvatarStorageService] Missing private avatar storage reference', {
        kind: input.kind,
        id: input.id,
        tenantId: input.tenantId ?? null,
        isPlatformAdmin: Boolean(input.isPlatformAdmin),
      })
      return null
    }

    const bucket = record.bucket || AVATAR_BUCKET
    const supabase = getSupabaseServiceClient()
    const { data, error } = await supabase.storage.from(bucket).download(record.path)
    if (error || !data) {
      console.warn('[AvatarStorageService] Failed to download private avatar object', {
        kind: input.kind,
        id: input.id,
        tenantId: input.tenantId ?? null,
        bucket,
        path: record.path,
        message: error?.message ?? 'No object data returned',
        statusCode: (error as any)?.statusCode ?? null,
      })
      return null
    }

    return {
      bytes: Buffer.from(await data.arrayBuffer()),
      contentType: normalizeContentType(record.contentType),
    }
  }

  private async loadAvatarRecord(input: ResolveAvatarInput): Promise<AvatarRecord | null> {
    if (input.kind === 'user') {
      let query = this.db
        .selectFrom('user_profiles')
        .select([
          'avatar_storage_bucket as bucket',
          'avatar_storage_path as path',
          'avatar_content_type as contentType',
        ])
        .where('user_id', '=', input.id)

      const isSelf = input.actorUserId === input.id
      if (!input.isPlatformAdmin && !isSelf) {
        if (!input.tenantId) return null
        query = query.where('tenant_id', '=', input.tenantId)
      }

      return (await query.executeTakeFirst()) ?? null
    }

    if (input.kind === 'contact') {
      let query = this.db
        .selectFrom('contact')
        .select([
          'avatar_storage_bucket as bucket',
          'avatar_storage_path as path',
          'avatar_content_type as contentType',
        ])
        .where('id', '=', input.id)

      if (!input.isPlatformAdmin) {
        if (!input.tenantId) return null
        query = query.where('tenant_id', '=', input.tenantId)
      }

      return (await query.executeTakeFirst()) ?? null
    }

    let overrideQuery = this.db
      .selectFrom('agent_user_override')
      .select([
        'avatar_storage_bucket as bucket',
        'avatar_storage_path as path',
        'avatar_content_type as contentType',
      ])
      .where('agent_id', '=', input.id)
      .where('avatar_storage_path', 'is not', null)

    if (!input.isPlatformAdmin) {
      if (!input.tenantId) return null
      overrideQuery = overrideQuery.where('tenant_id', '=', input.tenantId)
    }

    const override = await overrideQuery.executeTakeFirst()
    if (override?.path) return override

    let agentQuery = this.db
      .selectFrom('agent')
      .select([
        'avatar_storage_bucket as bucket',
        'avatar_storage_path as path',
        'avatar_content_type as contentType',
      ])
      .where('id', '=', input.id)

    if (!input.isPlatformAdmin) {
      if (!input.tenantId) return null
      agentQuery = agentQuery.where('tenant_id', '=', input.tenantId)
    }

    return (await agentQuery.executeTakeFirst()) ?? null
  }
}

export const avatarStorageService = new AvatarStorageService()
