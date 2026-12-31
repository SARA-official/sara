import { getApiBaseUrl } from '../api-config'
import { getAuthHeaders } from '../auth-utils'

/**
 * Per-reader chat organization (SPEC §2 window sidebar): pins, member folders, thread placements
 * and the DAM "files from chats" count. The types mirror the response schemas of
 * `apps/core/src/routes/chat/thread-organization.ts`; only the fields a surface reads are listed.
 *
 * Absent-tables tolerance is part of the contract: while the migration train has not applied the
 * pins/folders tables, `GET /organization` answers `200 { supported: false, ... }` and every write
 * answers `409` with `code: 'chat_organization_unavailable'`, so the rail can hide its
 * PINNED/FOLDERS controls instead of drawing dead buttons.
 */

export const CHAT_ORGANIZATION_UNAVAILABLE = 'chat_organization_unavailable'

export interface ChatThreadPin {
  thread_id: string
  pinned_at: string
}

export interface ChatThreadFolder {
  id: string
  name: string
  position: number
  deleted_at: string | null
}

export interface ChatThreadPlacement {
  thread_id: string
  folder_id: string
}

export interface ChatThreadOrganization {
  supported: boolean
  pins: ChatThreadPin[]
  folders: ChatThreadFolder[]
  placements: ChatThreadPlacement[]
  /** The tenant's chat-uploads folder and its file count; `null` when there is nothing to count. */
  files_from_chats: { folder_id: string; count: number } | null
}

export interface ChatThreadReaderState {
  thread_id: string
  pinned_at: string | null
  folder_id: string | null
}

export class ChatThreadOrganizationApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string | null
  ) {
    super(message)
    this.name = 'ChatThreadOrganizationApiError'
  }
}

/** True when the error is Core saying the organization tables are not applied on this database. */
export function isChatOrganizationUnavailable(error: unknown): boolean {
  return (
    error instanceof ChatThreadOrganizationApiError &&
    error.status === 409 &&
    error.code === CHAT_ORGANIZATION_UNAVAILABLE
  )
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(`${getApiBaseUrl()}${path}`, {
    ...init,
    headers: { ...(await getAuthHeaders()), ...(init.headers ?? {}) },
  })
  const body = (await response.json().catch(() => null)) as Record<string, unknown> | null
  if (!response.ok) {
    const error = body?.error
    throw new ChatThreadOrganizationApiError(
      typeof error === 'object' && error !== null && typeof (error as { message?: unknown }).message === 'string'
        ? (error as { message: string }).message
        : typeof error === 'string'
          ? error
          : `${response.status} ${response.statusText}`,
      response.status,
      typeof error === 'object' && error !== null && typeof (error as { code?: unknown }).code === 'string'
        ? (error as { code: string }).code
        : null
    )
  }
  return body as T
}

const enc = encodeURIComponent

export const chatThreadOrganizationApi = {
  /** The reader's whole organization state; `supported: false` while the tables are absent. */
  getOrganization(): Promise<ChatThreadOrganization> {
    return request('/api/chat/threads/organization')
  },
  createFolder(name: string): Promise<ChatThreadFolder> {
    return request('/api/chat/threads/folders', {
      method: 'POST',
      body: JSON.stringify({ name }),
    })
  },
  /** Positions 1..n in the given order; Core answers the reordered folder list. */
  reorderFolders(order: string[]): Promise<{ folders: ChatThreadFolder[] }> {
    return request('/api/chat/threads/folders/reorder', {
      method: 'PATCH',
      body: JSON.stringify({ order }),
    })
  },
  updateFolder(
    folderId: string,
    patch: { name?: string; position?: number }
  ): Promise<ChatThreadFolder> {
    return request(`/api/chat/threads/folders/${enc(folderId)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    })
  },
  /** Soft delete; the folder's conversations fall back to the date groups. */
  deleteFolder(folderId: string): Promise<{ id: string; deleted_at: string }> {
    return request(`/api/chat/threads/folders/${enc(folderId)}`, { method: 'DELETE' })
  },
  restoreFolder(folderId: string): Promise<ChatThreadFolder> {
    return request(`/api/chat/threads/folders/${enc(folderId)}/restore`, {
      method: 'POST',
      body: JSON.stringify({}),
    })
  },
  setReaderState(
    threadId: string,
    patch: { pinned?: boolean; folder_id?: string | null }
  ): Promise<ChatThreadReaderState> {
    return request(`/api/chat/threads/${enc(threadId)}/reader-state`, {
      method: 'PUT',
      body: JSON.stringify(patch),
    })
  },
}
