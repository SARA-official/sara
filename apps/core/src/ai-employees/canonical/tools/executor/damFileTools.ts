import { getFolderId } from '../../../../db/repositories/asset'
import { auditLogService } from '../../../../services/logging/AuditLogService'
import { AssetService, assetService } from '../../../../services/AssetService'
import { TenantAccessError, tenantAccessService } from '../../../../services/TenantAccessService'
import {
  resolvePreparedObjectMailboxAccess,
  type PreparedObjectMailboxAccess,
} from '../../../../services/prepared-metadata/PreparedObjectReadService'
import { executionError, notFoundError, validationError } from './shared'
import { policyDeniedError } from './errors'
import type { CanonicalAgentExecutorContext } from './shared'

type AssetPlaceLinkAction = 'place' | 'move' | 'link'
type AssetLinkEntityType = 'contact' | 'initiative'

interface AssetPlaceLinkPayload {
  action: AssetPlaceLinkAction
  asset_id: string
  folder_id?: string
  from_folder_id?: string
  entity_type?: AssetLinkEntityType
  entity_id?: string
}

interface CurrentAssetState {
  folderIds: string[]
  entityLinks: Array<{ entity_type: string; entity_id: string }>
}

function assetNotFound(error: unknown): boolean {
  return error instanceof Error && error.name === 'AssetNotFoundError'
}

function readCurrentState(asset: unknown): CurrentAssetState | null {
  if (!asset || typeof asset !== 'object') return null
  const record = asset as {
    folders?: unknown
    entity_links?: unknown
  }
  if (!Array.isArray(record.folders) || !Array.isArray(record.entity_links)) return null

  const folderIds: string[] = []
  for (const folder of record.folders) {
    if (
      !folder ||
      typeof folder !== 'object' ||
      typeof (folder as { id?: unknown }).id !== 'string'
    ) {
      return null
    }
    folderIds.push((folder as { id: string }).id)
  }

  const entityLinks: CurrentAssetState['entityLinks'] = []
  for (const link of record.entity_links) {
    if (
      !link ||
      typeof link !== 'object' ||
      typeof (link as { entity_type?: unknown }).entity_type !== 'string' ||
      typeof (link as { entity_id?: unknown }).entity_id !== 'string'
    ) {
      return null
    }
    entityLinks.push({
      entity_type: (link as { entity_type: string }).entity_type,
      entity_id: (link as { entity_id: string }).entity_id,
    })
  }

  return { folderIds, entityLinks }
}

function hasLink(
  links: CurrentAssetState['entityLinks'],
  entityType: string,
  entityId: string
): boolean {
  return links.some((link) => link.entity_type === entityType && link.entity_id === entityId)
}

async function resolveMailboxAccess(
  ctx: CanonicalAgentExecutorContext,
  userId: string
): Promise<PreparedObjectMailboxAccess | string> {
  try {
    const access = await resolvePreparedObjectMailboxAccess(ctx.db, { use: 'reading',
      tenantId: ctx.input.tenantId,
      userId,
      allowReadGrants: false,
    })
    if (
      access.tenantId !== ctx.input.tenantId ||
      access.mailboxOwnerUserId?.toLowerCase() !== userId.toLowerCase()
    ) {
      return policyDeniedError('DAM access could not be verified for the acting workspace user.')
    }
    return access
  } catch {
    return executionError(
      'DAM mailbox access could not be verified; no asset change was attempted.',
      { authority_check: 'mailbox_scope_unavailable' },
      undefined,
      { runtimeRetryable: true, plannerRetryable: false }
    )
  }
}

async function targetExistsInTenant(
  ctx: CanonicalAgentExecutorContext,
  entityType: AssetLinkEntityType,
  entityId: string
): Promise<boolean> {
  if (entityType === 'contact') {
    const contact = await ctx.db
      .selectFrom('contact')
      .select('id')
      .where('id', '=', entityId)
      .where('tenant_id', '=', ctx.input.tenantId)
      .executeTakeFirst()
    return Boolean(contact)
  }

  const initiative = await ctx.db
    .selectFrom('initiative')
    .select('id')
    .where('id', '=', entityId)
    .where('tenant_id', '=', ctx.input.tenantId)
    .executeTakeFirst()
  return Boolean(initiative)
}

async function folderExistsInTenant(
  ctx: CanonicalAgentExecutorContext,
  folderId: string
): Promise<boolean> {
  const folder = await getFolderId(ctx.db, ctx.input.tenantId, folderId)
  return Boolean(folder)
}

function result(
  action: AssetPlaceLinkAction,
  assetId: string,
  changed: boolean,
  detail: Record<string, string>
): string {
  return JSON.stringify(
    {
      status: changed ? 'updated' : 'unchanged',
      action,
      asset_id: assetId,
      ...detail,
    },
    null,
    2
  )
}

/**
 * Places an asset in a folder, moves it between folders, or links it to one tenant entity. The
 * AssetService API replaces folder/link arrays, so each write starts from the exact mailbox-scoped
 * asset read and carries both complete arrays to avoid dropping unrelated memberships.
 */
export async function executeCanonicalAgentDamFileTool(
  ctx: CanonicalAgentExecutorContext
): Promise<string | null> {
  const { input, parsed, db } = ctx
  if (input.toolName !== 'document_place') return null

  const payload = parsed.data as AssetPlaceLinkPayload
  if (!input.userId?.trim()) {
    return policyDeniedError('DAM changes require the authenticated requesting user.')
  }

  const userId = input.userId.trim()
  try {
    const membership = await tenantAccessService.resolveTenantContext({
      userId,
      requestedTenantId: input.tenantId,
    })
    if (
      membership.tenantId !== input.tenantId ||
      (membership.tenantRole !== 'admin' && membership.tenantRole !== 'user')
    ) {
      return policyDeniedError('DAM changes require a user or admin role in the active workspace.')
    }
  } catch (error) {
    if (error instanceof TenantAccessError) {
      return policyDeniedError('The authenticated user cannot change DAM files in this workspace.')
    }
    return executionError(
      'DAM workspace access could not be verified; no asset change was attempted.',
      { authority_check: 'tenant_membership_unavailable' },
      undefined,
      { runtimeRetryable: true, plannerRetryable: false }
    )
  }

  if (payload.action !== 'place' && payload.action !== 'move' && payload.action !== 'link') {
    return validationError('Choose place, move, or link for the DAM file action.')
  }
  if ((payload.action === 'place' || payload.action === 'move') && !payload.folder_id) {
    return validationError('Choose the destination folder for this DAM file action.')
  }
  if (payload.action === 'move' && !payload.from_folder_id) {
    return validationError('Choose the folder this DAM file should move out of.')
  }
  if (
    payload.action === 'link' &&
    (!payload.entity_type ||
      !payload.entity_id ||
      (payload.entity_type !== 'contact' && payload.entity_type !== 'initiative'))
  ) {
    return validationError('Link a DAM file to one contact or initiative in this workspace.')
  }

  const mailboxAccess = await resolveMailboxAccess(ctx, userId)
  if (typeof mailboxAccess === 'string') return mailboxAccess

  let asset: unknown
  try {
    asset = await assetService.getById(input.tenantId, payload.asset_id, {
      mailbox_access: mailboxAccess,
    })
  } catch (error) {
    if (assetNotFound(error)) {
      return notFoundError('The DAM file is not available in this workspace or mailbox scope.')
    }
    return executionError(
      'The DAM file could not be read; no change was attempted.',
      { stage: 'asset_read' },
      undefined,
      { runtimeRetryable: true, plannerRetryable: false }
    )
  }

  const current = readCurrentState(asset)
  if (!current) {
    return executionError(
      'The DAM file folder and link state could not be read safely; no change was attempted.',
      { stage: 'asset_state_unavailable' },
      undefined,
      { runtimeRetryable: false, plannerRetryable: false }
    )
  }

  const folderIds = [...current.folderIds]
  const entityLinks = [...current.entityLinks]
  let changed = false
  const detail: Record<string, string> = {}

  try {
    if (payload.action === 'place' || payload.action === 'move') {
      const destinationId = payload.folder_id!
      if (!(await folderExistsInTenant(ctx, destinationId))) {
        return validationError('The destination folder is unavailable in this workspace.')
      }

      if (payload.action === 'place') {
        if (!folderIds.includes(destinationId)) {
          folderIds.push(destinationId)
          changed = true
        }
        detail.folder_id = destinationId
      } else {
        const sourceId = payload.from_folder_id!
        if (!folderIds.includes(sourceId) && !folderIds.includes(destinationId)) {
          return validationError(
            'The DAM file is not currently in the folder selected to move from.'
          )
        }
        if (folderIds.includes(sourceId) && sourceId !== destinationId) {
          const retainedFolders = folderIds.filter((folderId) => folderId !== sourceId)
          if (!retainedFolders.includes(destinationId)) retainedFolders.push(destinationId)
          folderIds.splice(0, folderIds.length, ...retainedFolders)
          changed = true
        }
        detail.from_folder_id = sourceId
        detail.folder_id = destinationId
      }
    } else {
      const entityType = payload.entity_type!
      const entityId = payload.entity_id!
      if (!(await targetExistsInTenant(ctx, entityType, entityId))) {
        return validationError('The contact or initiative is unavailable in this workspace.')
      }
      if (!hasLink(entityLinks, entityType, entityId)) {
        entityLinks.push({ entity_type: entityType, entity_id: entityId })
        changed = true
      }
      detail.entity_type = entityType
      detail.entity_id = entityId
    }
  } catch {
    return executionError(
      'The DAM destination could not be verified; no asset change was attempted.',
      { authority_check: 'target_tenant_validation_unavailable' },
      undefined,
      { runtimeRetryable: true, plannerRetryable: false }
    )
  }

  if (!changed) return result(payload.action, payload.asset_id, false, detail)

  try {
    const persist = (service: Pick<AssetService, 'updateAsset'>) => service.updateAsset({
      tenant_id: input.tenantId,
      actor_id: userId,
      asset_id: payload.asset_id,
      folder_ids: folderIds,
      entity_links: entityLinks,
      mailbox_access: mailboxAccess,
    })
    if (input.referenceStore?.principalMailRead) {
      await db.transaction().execute(async (trx) => {
        // updateAsset reuses an injected transaction (its folder branch checks isTransaction),
        // including link replacement and the existing Asset audit; it does not nest a transaction.
        await persist(new AssetService(trx))
        await auditLogService.logPrincipalMailProvenance(trx, {
          tenantId: input.tenantId, tableName: 'assets', recordPk: payload.asset_id,
        })
      })
    } else await persist(assetService)
  } catch (error) {
    if (assetNotFound(error)) {
      return notFoundError(
        'The DAM file is no longer available in this workspace or mailbox scope.'
      )
    }
    if (error instanceof Error && error.message === 'Asset is read-only') {
      return policyDeniedError('This DAM file is read-only and cannot be changed.')
    }
    return executionError(
      'The DAM file update could not be confirmed; reread it before retrying.',
      { stage: 'asset_update' },
      undefined,
      { runtimeRetryable: false, plannerRetryable: true }
    )
  }

  return result(payload.action, payload.asset_id, true, detail)
}
