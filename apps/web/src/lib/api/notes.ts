import { getApiBaseUrl } from '../api-config'
import { getAuthenticatedSession, getAuthHeaders } from '../auth-utils'
import { getSupabaseClient } from '../supabase/client'

export type NoteStatus = 'active' | 'archived' | 'deleted'
export type NoteLinkType = 'mention' | 'related' | 'source' | 'attachment'
export type NoteLinkCreatedBy = 'user' | 'ai_employee' | 'system'

export interface NoteLink {
  id: string
  tenant_id: string
  note_id: string
  entity_type: string
  entity_id: string
  link_type: NoteLinkType
  created_by: NoteLinkCreatedBy
  confidence_score: number | null
  created_at: string
  entity_label?: string
  entity_secondary?: string | null
}

export interface NoteVersion {
  id: string
  note_id: string
  asset_version_id: string
  version_number: number
  is_checkpoint?: boolean
  checkpoint_label?: string | null
  checkpoint_note?: string | null
  created_by: string
  created_at: string
  mime: string
  size_bytes: number | null
  filename: string
  storage_bucket: string
  storage_path: string
  status: string
}

export interface Note {
  id: string
  tenant_id: string
  owner_id: string
  title: string
  status: NoteStatus
  pinned: boolean
  note_folder_id: string | null
  current_asset_id: string | null
  current_asset_version_id: string | null
  current_version_number?: number | null
  preview_text: string | null
  word_count: number | null
  created_at: string
  updated_at: string
  deleted_at: string | null
  link_count?: number
  version_count?: number
}

export interface NoteFolder {
  id: string
  name: string
  note_count: number
  created_at: string
}

export interface NoteDetail extends Note {
  folder: {
    id: string
    name: string
    parent_id: string | null
  } | null
  links: NoteLink[]
  versions: NoteVersion[]
  /** Total version count; `versions` carries only the newest page. */
  version_total?: number
}

export interface NoteContent {
  note_id: string
  markdown: string
  asset_id: string
  asset_version_id: string
  version_number: number
  updated_at: string
}

export interface ListNotesFilters {
  status?: NoteStatus
  owner?: string
  folder?: string
  pinned?: boolean
  linked_entity_type?: string
  linked_entity_id?: string
  updated_from?: string
  updated_to?: string
  search?: string
  sort_by?: 'updated_at' | 'created_at'
  sort_order?: 'asc' | 'desc'
  limit?: number
}

export interface ListNotesPageFilters extends Omit<ListNotesFilters, 'limit'> {
  page?: number
  page_size?: number
}

export interface NotesPage {
  items: Note[]
  page_info: {
    page: number
    page_size: number
    total: number
    total_pages: number
    has_next_page: boolean
    has_previous_page: boolean
  }
}

export interface NoteLinkInput {
  entity_type: string
  entity_id: string
  link_type?: NoteLinkType
  created_by?: NoteLinkCreatedBy
  confidence_score?: number | null
}

export interface LinkableEntity {
  entity_type: string
  entity_id: string
  label: string
  secondary: string | null
}

export type NoteAiAction = 'structure' | 'rewrite' | 'rewrite_and_structure'

export interface NoteAiActionResponse {
  action: NoteAiAction
  model: string
  output_markdown: string
}

export class NotesApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message)
    this.name = 'NotesApiError'
  }
}

async function parseResponse<T>(response: Response): Promise<T> {
  if (response.ok) {
    return response.json()
  }

  let message = `Request failed: ${response.status}`
  if (response.status === 401 && typeof window !== 'undefined') {
    message = 'Session expired — refreshing your sign-in'
    void recoverFromExpiredSession()
  }
  try {
    const errorBody = (await response.json()) as {
      error?: { message?: string } | string
      message?: string
    }
    if (typeof errorBody.error === 'string') {
      message = errorBody.error
    } else if (errorBody.error?.message) {
      message = errorBody.error.message
    } else if (errorBody.message) {
      message = errorBody.message
    }
  } catch {
    // keep fallback message
  }

  throw new NotesApiError(message, response.status)
}

let sessionRecoveryInFlight = false

async function recoverFromExpiredSession(): Promise<void> {
  if (sessionRecoveryInFlight) return
  sessionRecoveryInFlight = true
  try {
    const { data } = await getSupabaseClient().auth.refreshSession()
    if (!data.session) {
      redirectToLogin()
    }
  } catch {
    redirectToLogin()
  } finally {
    sessionRecoveryInFlight = false
  }
}

function redirectToLogin(): void {
  const returnUrl = encodeURIComponent(window.location.pathname + window.location.search)
  window.location.assign(`/login?returnUrl=${returnUrl}`)
}

export class NotesApiClient {
  private baseUrl() {
    return getApiBaseUrl()
  }

  async listFolders(): Promise<NoteFolder[]> {
    const response = await fetch(`${this.baseUrl()}/api/notes/folders`, {
      headers: await getAuthHeaders(),
      cache: 'no-store',
    })
    return (await parseResponse<{ folders: NoteFolder[] }>(response)).folders
  }

  async createFolder(name: string): Promise<NoteFolder> {
    const response = await fetch(`${this.baseUrl()}/api/notes/folders`, {
      method: 'POST',
      headers: await getAuthHeaders(),
      body: JSON.stringify({ name }),
    })
    return parseResponse<NoteFolder>(response)
  }

  async renameFolder(folderId: string, name: string): Promise<void> {
    const response = await fetch(`${this.baseUrl()}/api/notes/folders/${folderId}`, {
      method: 'PATCH',
      headers: await getAuthHeaders(),
      body: JSON.stringify({ name }),
    })
    await parseResponse<unknown>(response)
  }

  async deleteFolder(folderId: string): Promise<void> {
    const response = await fetch(`${this.baseUrl()}/api/notes/folders/${folderId}`, {
      method: 'DELETE',
      headers: await getAuthHeaders(),
    })
    if (!response.ok) await parseResponse<unknown>(response)
  }

  async listNotes(filters: ListNotesFilters = {}): Promise<Note[]> {
    const query = new URLSearchParams()
    if (filters.status) query.set('status', filters.status)
    if (filters.owner) query.set('owner', filters.owner)
    if (filters.folder) query.set('folder', filters.folder)
    if (typeof filters.pinned === 'boolean') query.set('pinned', String(filters.pinned))
    if (filters.linked_entity_type) query.set('linked_entity_type', filters.linked_entity_type)
    if (filters.linked_entity_id) query.set('linked_entity_id', filters.linked_entity_id)
    if (filters.updated_from) query.set('updated_from', filters.updated_from)
    if (filters.updated_to) query.set('updated_to', filters.updated_to)
    if (filters.search) query.set('search', filters.search)
    if (filters.sort_by) query.set('sort_by', filters.sort_by)
    if (filters.sort_order) query.set('sort_order', filters.sort_order)
    if (typeof filters.limit === 'number') query.set('limit', String(filters.limit))

    const response = await fetch(`${this.baseUrl()}/api/notes?${query.toString()}`, {
      headers: await getAuthHeaders(),
      cache: 'no-store',
    })

    return parseResponse<Note[]>(response)
  }

  private async readNotesPage(
    filters: ListNotesPageFilters,
    headers: HeadersInit,
    signal?: AbortSignal,
  ): Promise<NotesPage> {
    const query = new URLSearchParams()
    if (filters.status) query.set('status', filters.status)
    if (filters.owner) query.set('owner', filters.owner)
    if (filters.folder) query.set('folder', filters.folder)
    if (typeof filters.pinned === 'boolean') query.set('pinned', String(filters.pinned))
    if (filters.linked_entity_type) query.set('linked_entity_type', filters.linked_entity_type)
    if (filters.linked_entity_id) query.set('linked_entity_id', filters.linked_entity_id)
    if (filters.updated_from) query.set('updated_from', filters.updated_from)
    if (filters.updated_to) query.set('updated_to', filters.updated_to)
    if (filters.search) query.set('search', filters.search)
    if (filters.sort_by) query.set('sort_by', filters.sort_by)
    if (filters.sort_order) query.set('sort_order', filters.sort_order)
    if (typeof filters.page === 'number') query.set('page', String(filters.page))
    if (typeof filters.page_size === 'number') query.set('page_size', String(filters.page_size))

    const response = await fetch(`${this.baseUrl()}/api/notes?${query.toString()}`, {
      headers,
      cache: 'no-store',
      signal,
    })

    return parseResponse<NotesPage>(response)
  }

  async listNotesPage(filters: ListNotesPageFilters = {}): Promise<NotesPage> {
    return this.readNotesPage(filters, await getAuthHeaders())
  }

  async listAllNotes(
    filters: Omit<ListNotesPageFilters, 'page' | 'page_size'>,
    userId: string,
    signal: AbortSignal,
  ): Promise<Note[]> {
    const session = await getAuthenticatedSession()
    signal.throwIfAborted()
    if (session?.user.id !== userId) throw new NotesApiError('Note list session changed', 401)
    const headers = await getAuthHeaders({ session: async () => session })
    const notes = new Map<string, Note>()
    let total: number | undefined
    for (let page = 1; ; page += 1) {
      const { items, page_info } = await this.readNotesPage({ ...filters, page, page_size: 100 }, headers, signal)
      total ??= page_info.total
      if (page_info.page !== page || page_info.total !== total ||
        (page_info.has_next_page && page >= page_info.total_pages)) {
        throw new Error('The note list changed while it was loading')
      }
      for (const note of items) notes.set(note.id, note)
      if (!page_info.has_next_page) {
        if (notes.size !== total) throw new Error('The complete note list could not be read')
        return [...notes.values()]
      }
    }
  }

  async createNote(input: {
    title?: string
    initial_markdown: string
    note_folder_id?: string | null
    links?: NoteLinkInput[]
  }): Promise<NoteDetail> {
    const response = await fetch(`${this.baseUrl()}/api/notes`, {
      method: 'POST',
      headers: await getAuthHeaders(),
      body: JSON.stringify(input),
    })
    return parseResponse<NoteDetail>(response)
  }

  async getNote(noteId: string): Promise<NoteDetail> {
    const response = await fetch(`${this.baseUrl()}/api/notes/${noteId}`, {
      headers: await getAuthHeaders(),
      cache: 'no-store',
    })
    return parseResponse<NoteDetail>(response)
  }

  async patchNote(
    noteId: string,
    input: {
      title?: string
      status?: NoteStatus
      pinned?: boolean
      note_folder_id?: string | null
    }
  ): Promise<NoteDetail> {
    const response = await fetch(`${this.baseUrl()}/api/notes/${noteId}`, {
      method: 'PATCH',
      headers: await getAuthHeaders(),
      body: JSON.stringify(input),
    })
    return parseResponse<NoteDetail>(response)
  }

  async getContent(noteId: string, version?: number): Promise<NoteContent> {
    const query = typeof version === 'number' ? `?version=${version}` : ''
    const response = await fetch(`${this.baseUrl()}/api/notes/${noteId}/content${query}`, {
      headers: await getAuthHeaders(),
      cache: 'no-store',
    })
    return parseResponse<NoteContent>(response)
  }

  async updateContent(noteId: string, markdown: string): Promise<NoteDetail> {
    const response = await fetch(`${this.baseUrl()}/api/notes/${noteId}/content`, {
      method: 'PUT',
      headers: await getAuthHeaders(),
      body: JSON.stringify({ markdown }),
    })
    return parseResponse<NoteDetail>(response)
  }

  async addLinks(noteId: string, links: NoteLinkInput[]): Promise<NoteDetail> {
    const response = await fetch(`${this.baseUrl()}/api/notes/${noteId}/links`, {
      method: 'POST',
      headers: await getAuthHeaders(),
      body: JSON.stringify({ links }),
    })
    return parseResponse<NoteDetail>(response)
  }

  async removeLink(noteId: string, linkId: string): Promise<NoteDetail> {
    const response = await fetch(`${this.baseUrl()}/api/notes/${noteId}/links/${linkId}`, {
      method: 'DELETE',
      headers: await getAuthHeaders(),
    })
    return parseResponse<NoteDetail>(response)
  }

  async restoreVersion(noteId: string, versionNumber: number): Promise<NoteDetail> {
    const response = await fetch(`${this.baseUrl()}/api/notes/${noteId}/restore/${versionNumber}`, {
      method: 'POST',
      headers: await getAuthHeaders(),
    })
    return parseResponse<NoteDetail>(response)
  }

  async listNoteVersions(
    noteId: string,
    offset: number,
    limit: number
  ): Promise<{ versions: NoteDetail['versions']; total: number }> {
    const response = await fetch(
      `${this.baseUrl()}/api/notes/${noteId}/versions?offset=${offset}&limit=${limit}`,
      {
        headers: await getAuthHeaders(),
      }
    )
    return parseResponse<{ versions: NoteDetail['versions']; total: number }>(response)
  }

  async createCheckpoint(
    noteId: string,
    input: { label: string; note?: string | null; version_number?: number }
  ): Promise<NoteDetail> {
    const response = await fetch(`${this.baseUrl()}/api/notes/${noteId}/checkpoints`, {
      method: 'POST',
      headers: await getAuthHeaders(),
      body: JSON.stringify(input),
    })
    return parseResponse<NoteDetail>(response)
  }

  async searchEntities(query: {
    q: string
    entity_type?: string
    limit?: number
  }): Promise<{ items: LinkableEntity[] }> {
    const params = new URLSearchParams()
    params.set('q', query.q)
    if (query.entity_type) params.set('entity_type', query.entity_type)
    if (typeof query.limit === 'number') params.set('limit', String(query.limit))

    const response = await fetch(`${this.baseUrl()}/api/notes/entity-search?${params.toString()}`, {
      headers: await getAuthHeaders(),
      cache: 'no-store',
    })
    return parseResponse<{ items: LinkableEntity[] }>(response)
  }

  async runAiAction(
    noteId: string,
    input: {
      action: NoteAiAction
      input_markdown: string
      instruction?: string
    }
  ): Promise<NoteAiActionResponse> {
    const response = await fetch(`${this.baseUrl()}/api/notes/${noteId}/ai-action`, {
      method: 'POST',
      headers: await getAuthHeaders(),
      body: JSON.stringify(input),
    })
    return parseResponse<NoteAiActionResponse>(response)
  }
}

export const notesApi = new NotesApiClient()
