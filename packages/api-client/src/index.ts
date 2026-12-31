import { z } from 'zod'
import {
  ApiErrorEnvelopeSchema,
  AuthLoginResponseSchema,
  AuthMeResponseSchema,
  AssetSchema,
  type CollectionPage,
  ChatCommandRequestSchema,
  ChatMessageSchema,
  ChatStreamRequestSchema,
  ChatThreadSchema,
  CompanySchema,
  ContactSchema,
  CoreEngineResultSchema,
  NoteSchema,
  SARA_API_PATHS,
  StartLayoutsResponseSchema,
  StartOverviewResponseSchema,
  StartResumeInputSchema,
  TaskSchema,
  TenantSchema,
  UserProfileSchema,
  toCollectionPage,
  type Asset,
  type ChatCommandRequest,
  type ChatMessage,
  type ChatStreamRequest,
  type ChatThread,
  type Company,
  type Contact,
  type CoreEngineResult,
  type Note,
  type NoteDetail,
  type NoteContent,
  type StartLayoutsResponse,
  type StartOverviewResponse,
  type StartResumeInput,
  type Task,
  type Tenant,
} from '@sara/contracts'

export type ApiFetch = typeof fetch

export interface SaraApiClientConfig {
  baseUrl: string
  getAccessToken?: () => string | null | Promise<string | null>
  fetchImpl?: ApiFetch
}

export interface StreamEvent {
  event: string
  data: unknown
}

export interface StreamChatHandlers {
  onEvent?: (event: StreamEvent) => void
  onData?: (data: unknown) => void
  onChunk?: (chunk: string) => void
  onError?: (error: Error) => void
  onDone?: () => void
}

function trimSlash(value: string): string {
  return value.replace(/\/+$/, '')
}

function buildUrl(baseUrl: string, path: string): string {
  return `${trimSlash(baseUrl)}${path.startsWith('/') ? path : `/${path}`}`
}

function parseJsonMaybe(text: string): unknown {
  const trimmed = text.trim()
  if (!trimmed) return null
  try {
    return JSON.parse(trimmed)
  } catch {
    return trimmed
  }
}

function parseSseChunk(chunk: string): StreamEvent | null {
  const lines = chunk.split(/\r?\n/)
  let event = 'message'
  const dataLines: string[] = []

  for (const line of lines) {
    if (line.startsWith('event:')) {
      event = line.slice('event:'.length).trim() || 'message'
    } else if (line.startsWith('data:')) {
      dataLines.push(line.slice('data:'.length).trimStart())
    }
  }

  if (dataLines.length === 0) {
    return null
  }

  const dataText = dataLines.join('\n')
  return {
    event,
    data: parseJsonMaybe(dataText),
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function normalizeNoteDetailPayload(payload: unknown): NoteDetail {
  const row = asRecord(payload)
  if (!row) {
    return payload as NoteDetail
  }

  return {
    ...(row as NoteDetail),
    links: Array.isArray(row.links) ? row.links : [],
    versions: Array.isArray(row.versions) ? row.versions : [],
    folder: asRecord(row.folder) ? (row.folder as NoteDetail['folder']) : null,
    created_at:
      row.created_at === null || row.created_at === undefined ? undefined : String(row.created_at),
    updated_at:
      row.updated_at === null || row.updated_at === undefined ? undefined : String(row.updated_at),
    deleted_at:
      row.deleted_at === null || row.deleted_at === undefined ? null : String(row.deleted_at),
  }
}

function normalizeNoteContentPayload(payload: unknown): NoteContent {
  const row = asRecord(payload)
  if (!row) {
    return payload as NoteContent
  }

  return {
    ...(row as NoteContent),
    note_id: String(row.note_id ?? ''),
    markdown: typeof row.markdown === 'string' ? row.markdown : '',
    asset_id: String(row.asset_id ?? ''),
    asset_version_id: String(row.asset_version_id ?? ''),
    version_number:
      typeof row.version_number === 'number'
        ? row.version_number
        : Number(row.version_number ?? 1) || 1,
    updated_at:
      row.updated_at === null || row.updated_at === undefined ? undefined : String(row.updated_at),
  }
}

async function readJsonResponse(response: Response): Promise<unknown> {
  const text = await response.text()
  return parseJsonMaybe(text)
}

export class SaraApiClient {
  private readonly baseUrl: string
  private readonly getAccessToken?: () => string | null | Promise<string | null>
  private readonly fetchImpl: ApiFetch

  constructor(config: SaraApiClientConfig) {
    this.baseUrl = trimSlash(config.baseUrl)
    this.getAccessToken = config.getAccessToken
    this.fetchImpl = config.fetchImpl ?? globalThis.fetch.bind(globalThis)
  }

  private async authHeaders(extra?: HeadersInit): Promise<HeadersInit> {
    const token = this.getAccessToken ? await this.getAccessToken() : null
    return {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(extra || {}),
    }
  }

  private async request<T>(
    path: string,
    init: RequestInit = {},
    schema?: z.ZodType<T>
  ): Promise<T> {
    const headers = await this.authHeaders(init.headers)
    const response = await this.fetchImpl(buildUrl(this.baseUrl, path), {
      ...init,
      headers,
    })

    if (!response.ok) {
      const payload = await readJsonResponse(response)
      const errorEnvelope = ApiErrorEnvelopeSchema.safeParse(payload)
      const message =
        errorEnvelope.success && errorEnvelope.data.error.message
          ? errorEnvelope.data.error.message
          : `Request failed with ${response.status}`
      const error = new Error(message)
      ;(error as Error & { status?: number; payload?: unknown }).status = response.status
      ;(error as Error & { status?: number; payload?: unknown }).payload = payload
      throw error
    }

    if (response.status === 204) {
      return undefined as T
    }

    const payload = await readJsonResponse(response)
    if (schema) {
      return schema.parse(payload)
    }
    return payload as T
  }

  async authLogin(email: string, password: string) {
    return this.request(
      SARA_API_PATHS.auth.login,
      {
        method: 'POST',
        body: JSON.stringify({ email, password }),
      },
      AuthLoginResponseSchema
    )
  }

  async authRefresh(refreshToken: string) {
    return this.request(
      SARA_API_PATHS.auth.refresh,
      {
        method: 'POST',
        body: JSON.stringify({ refresh_token: refreshToken }),
      },
      z
        .object({
          status: z.string().optional(),
          access_token: z.string(),
          refresh_token: z.string(),
          expires_at: z.number().nullable().optional(),
        })
        .passthrough()
    )
  }

  async authMe() {
    return this.request(SARA_API_PATHS.auth.me, { method: 'GET' }, AuthMeResponseSchema)
  }

  async getUserProfile() {
    return this.request(
      SARA_API_PATHS.user.profile,
      { method: 'GET' },
      z
        .object({
          data: UserProfileSchema,
        })
        .passthrough()
    )
  }

  async listTenants(): Promise<Array<Tenant>> {
    const response = await this.request<unknown>(SARA_API_PATHS.tenants.list, { method: 'GET' })
    return toCollectionPage<Tenant>(response).items
  }

  async getTenant(tenantId: string): Promise<Tenant> {
    return this.request(SARA_API_PATHS.tenants.detail(tenantId), { method: 'GET' }, TenantSchema)
  }

  async getStartOverview(): Promise<StartOverviewResponse> {
    return this.request(
      SARA_API_PATHS.start.overview,
      { method: 'GET' },
      StartOverviewResponseSchema
    )
  }

  async recordStartResume(body: StartResumeInput): Promise<StartLayoutsResponse> {
    return this.request(
      SARA_API_PATHS.start.resume,
      {
        method: 'POST',
        body: JSON.stringify(StartResumeInputSchema.parse(body)),
      },
      StartLayoutsResponseSchema
    )
  }

  async listChatThreads(params?: {
    contextType?: string
    archived?: boolean
    limit?: number
    offset?: number
  }): Promise<CollectionPage<ChatThread>> {
    const search = new URLSearchParams()
    if (params?.contextType) search.set('context_type', params.contextType)
    if (typeof params?.archived === 'boolean') search.set('archived', String(params.archived))
    if (typeof params?.limit === 'number') search.set('limit', String(params.limit))
    if (typeof params?.offset === 'number') search.set('offset', String(params.offset))
    const response = await this.request<unknown>(
      `${SARA_API_PATHS.chat.threads}${search.toString() ? `?${search}` : ''}`,
      { method: 'GET' }
    )
    return toCollectionPage<ChatThread>(response)
  }

  async getChatThread(threadId: string): Promise<ChatThread> {
    return this.request(SARA_API_PATHS.chat.thread(threadId), { method: 'GET' }, ChatThreadSchema)
  }

  async createChatThread(body: {
    tenantId?: string
    contextType?: string | null
    contextId?: string | null
    hatId?: string | null
    currentMode?: string
    title?: string | null
    detectedEntities?: unknown[] | null
    isArchived?: boolean
  }): Promise<ChatThread> {
    return this.request(
      SARA_API_PATHS.chat.threads,
      {
        method: 'POST',
        body: JSON.stringify({
          tenant_id: body.tenantId,
          context_type: body.contextType ?? null,
          context_id: body.contextId ?? null,
          hat_id: body.hatId ?? null,
          current_mode: body.currentMode ?? 'standard',
          title: body.title ?? null,
          detected_entities: body.detectedEntities ?? null,
          is_archived: body.isArchived ?? false,
        }),
      },
      ChatThreadSchema
    )
  }

  async updateChatThread(
    threadId: string,
    body: {
      title?: string
      isArchived?: boolean
      currentMode?: string
      hatId?: string | null
      detectedEntities?: unknown[]
    }
  ): Promise<ChatThread> {
    return this.request(
      SARA_API_PATHS.chat.thread(threadId),
      {
        method: 'PATCH',
        body: JSON.stringify({
          title: body.title,
          is_archived: body.isArchived,
          current_mode: body.currentMode,
          hat_id: body.hatId,
          detected_entities: body.detectedEntities,
        }),
      },
      ChatThreadSchema
    )
  }

  async deleteChatThread(threadId: string): Promise<void> {
    await this.request(SARA_API_PATHS.chat.thread(threadId), { method: 'DELETE' })
  }

  async listChatMessages(threadId: string): Promise<CollectionPage<ChatMessage>> {
    const response = await this.request<unknown>(SARA_API_PATHS.chat.messages(threadId), {
      method: 'GET',
    })
    return toCollectionPage<ChatMessage>(response)
  }

  async appendChatMessage(
    threadId: string,
    body: {
      role: 'user' | 'assistant' | 'system'
      content: string | null
      reasoningContent?: string | null
      usedSnippets?: unknown[] | null
      sources?: unknown[] | null
    }
  ): Promise<ChatMessage> {
    return this.request(
      SARA_API_PATHS.chat.messages(threadId),
      {
        method: 'POST',
        body: JSON.stringify({
          role: body.role,
          content: body.content,
          reasoning_content: body.reasoningContent ?? null,
          used_snippets: body.usedSnippets ?? null,
          sources: body.sources ?? null,
        }),
      },
      ChatMessageSchema
    )
  }

  async executeChatCommand(body: ChatCommandRequest): Promise<CoreEngineResult> {
    return this.request(
      SARA_API_PATHS.chat.command,
      {
        method: 'POST',
        body: JSON.stringify(ChatCommandRequestSchema.parse(body)),
      },
      CoreEngineResultSchema
    )
  }

  async streamChat(body: ChatStreamRequest, handlers: StreamChatHandlers = {}): Promise<void> {
    const response = await this.fetchImpl(buildUrl(this.baseUrl, SARA_API_PATHS.chat.stream), {
      method: 'POST',
      headers: await this.authHeaders({
        Accept: 'text/event-stream',
      }),
      body: JSON.stringify(ChatStreamRequestSchema.parse(body)),
    })

    if (!response.ok) {
      const payload = await readJsonResponse(response)
      const errorEnvelope = ApiErrorEnvelopeSchema.safeParse(payload)
      throw new Error(
        errorEnvelope.success
          ? errorEnvelope.data.error.message
          : `Request failed with ${response.status}`
      )
    }

    const bodyStream = response.body
    if (!bodyStream) {
      const text = await response.text()
      for (const chunk of text.split(/\n\n+/)) {
        const parsed = parseSseChunk(chunk)
        if (!parsed) continue
        handlers.onEvent?.(parsed)
        handlers.onData?.(parsed.data)
        if (parsed.event === 'error') {
          const message =
            typeof parsed.data === 'string'
              ? parsed.data
              : parsed.data && typeof parsed.data === 'object' && 'message' in parsed.data
                ? String((parsed.data as Record<string, unknown>).message)
                : 'Chat stream error'
          handlers.onError?.(new Error(message))
        }
      }
      handlers.onDone?.()
      return
    }

    const reader = bodyStream.getReader()
    const decoder = new TextDecoder()
    let buffer = ''

    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })

      let boundary = buffer.indexOf('\n\n')
      while (boundary !== -1) {
        const chunk = buffer.slice(0, boundary).trim()
        buffer = buffer.slice(boundary + 2)
        if (chunk) {
          handlers.onChunk?.(chunk)
          const parsed = parseSseChunk(chunk)
          if (parsed) {
            handlers.onEvent?.(parsed)
            handlers.onData?.(parsed.data)
          }
        }
        boundary = buffer.indexOf('\n\n')
      }
    }

    if (buffer.trim()) {
      const parsed = parseSseChunk(buffer.trim())
      if (parsed) {
        handlers.onEvent?.(parsed)
        handlers.onData?.(parsed.data)
      }
    }

    handlers.onDone?.()
  }

  async listTasks(params?: {
    tenantId?: string
    status?: string
    boardId?: string
    withoutBoard?: boolean
    projectId?: string
    initiativeId?: string
    contactId?: string
    companyId?: string
    priority?: string
    search?: string
  }): Promise<CollectionPage<Task>> {
    const search = new URLSearchParams()
    if (params?.tenantId) search.set('tenant_id', params.tenantId)
    if (params?.status) search.set('status', params.status)
    if (params?.boardId) search.set('board_id', params.boardId)
    if (params?.withoutBoard !== undefined) search.set('without_board', String(params.withoutBoard))
    if (params?.projectId) search.set('project_id', params.projectId)
    if (params?.initiativeId) search.set('initiative_id', params.initiativeId)
    if (params?.contactId) search.set('contact_id', params.contactId)
    if (params?.companyId) search.set('company_id', params.companyId)
    if (params?.priority) search.set('priority', params.priority)
    if (params?.search) search.set('search', params.search)

    const response = await this.request<unknown>(
      `${SARA_API_PATHS.tasks.list}${search.toString() ? `?${search}` : ''}`,
      { method: 'GET' }
    )
    return toCollectionPage<Task>(response)
  }

  async getTask(taskId: string): Promise<Task> {
    return this.request(SARA_API_PATHS.tasks.detail(taskId), { method: 'GET' }, TaskSchema)
  }

  async createTask(body: {
    tenantId?: string
    title: string
    description?: string | null
    status?: string
    priority?: string
    dueDate?: string | null
    contactId?: string | null
    companyId?: string | null
    boardId?: string | null
    projectId?: string | null
    initiativeId?: string | null
    hatId?: string | null
    assigneeUserProfileId?: string | null
    assignedAgentId?: string | null
    agentLoopVersion?: string | null
  }): Promise<Task> {
    return this.request(
      SARA_API_PATHS.tasks.list,
      {
        method: 'POST',
        body: JSON.stringify({
          tenant_id: body.tenantId,
          title: body.title,
          description: body.description ?? undefined,
          status: body.status,
          priority: body.priority,
          due_date: body.dueDate ?? undefined,
          contact_id: body.contactId ?? undefined,
          company_id: body.companyId ?? undefined,
          board_id: body.boardId ?? undefined,
          project_id: body.projectId ?? undefined,
          initiative_id: body.initiativeId ?? undefined,
          hat_id: body.hatId ?? undefined,
          assignee_user_profile_id: body.assigneeUserProfileId ?? undefined,
          assigned_agent_id: body.assignedAgentId ?? undefined,
          agent_loop_version: body.agentLoopVersion ?? undefined,
        }),
      },
      TaskSchema
    )
  }

  async updateTask(
    taskId: string,
    body: {
      title?: string
      description?: string | null
      status?: string
      priority?: string
      dueDate?: string | null
      completedAt?: string | null
      contactId?: string | null
      companyId?: string | null
      boardId?: string | null
      projectId?: string | null
      initiativeId?: string | null
      hatId?: string | null
      assigneeUserProfileId?: string | null
      assignedAgentId?: string | null
      agentLoopVersion?: string | null
    }
  ): Promise<Task> {
    return this.request(
      SARA_API_PATHS.tasks.detail(taskId),
      {
        method: 'PATCH',
        body: JSON.stringify({
          title: body.title,
          description: body.description,
          status: body.status,
          priority: body.priority,
          due_date: body.dueDate,
          completed_at: body.completedAt,
          contact_id: body.contactId,
          company_id: body.companyId,
          board_id: body.boardId,
          project_id: body.projectId,
          initiative_id: body.initiativeId,
          hat_id: body.hatId,
          assignee_user_profile_id: body.assigneeUserProfileId,
          assigned_agent_id: body.assignedAgentId,
          agent_loop_version: body.agentLoopVersion,
        }),
      },
      TaskSchema
    )
  }

  async moveTask(
    taskId: string,
    status: string
  ): Promise<{ id: string; status: string; updated_at: string }> {
    return this.request(
      SARA_API_PATHS.tasks.detail(taskId).concat('/move'),
      {
        method: 'PATCH',
        body: JSON.stringify({ status }),
      },
      z
        .object({
          id: z.string(),
          status: z.string(),
          updated_at: z.string(),
        })
        .passthrough()
    )
  }

  async deleteTask(taskId: string): Promise<void> {
    await this.request(SARA_API_PATHS.tasks.detail(taskId), { method: 'DELETE' })
  }

  async listNotes(params?: {
    search?: string
    status?: string
    pinned?: boolean
    linkedEntityType?: string
    linkedEntityId?: string
    sortBy?: 'updated_at' | 'created_at'
    sortOrder?: 'asc' | 'desc'
    limit?: number
  }): Promise<CollectionPage<Note>> {
    const search = new URLSearchParams()
    if (params?.search) search.set('search', params.search)
    if (params?.status) search.set('status', params.status)
    if (typeof params?.pinned === 'boolean') search.set('pinned', String(params.pinned))
    if (params?.linkedEntityType) search.set('linked_entity_type', params.linkedEntityType)
    if (params?.linkedEntityId) search.set('linked_entity_id', params.linkedEntityId)
    if (params?.sortBy) search.set('sort_by', params.sortBy)
    if (params?.sortOrder) search.set('sort_order', params.sortOrder)
    if (typeof params?.limit === 'number') search.set('limit', String(params.limit))
    const response = await this.request<unknown>(
      `${SARA_API_PATHS.notes.list}${search.toString() ? `?${search}` : ''}`,
      { method: 'GET' }
    )
    return toCollectionPage<Note>(response)
  }

  async getNote(noteId: string): Promise<NoteDetail> {
    const payload = await this.request<unknown>(SARA_API_PATHS.notes.detail(noteId), {
      method: 'GET',
    })
    return normalizeNoteDetailPayload(payload)
  }

  async getNoteContent(noteId: string, version?: number): Promise<NoteContent> {
    const search = typeof version === 'number' ? `?version=${version}` : ''
    const payload = await this.request<unknown>(
      `${SARA_API_PATHS.notes.detail(noteId)}/content${search}`,
      { method: 'GET' }
    )
    return normalizeNoteContentPayload(payload)
  }

  async createNote(body: {
    title?: string
    initialMarkdown?: string
    noteFolderId?: string | null
    links?: Array<{
      entity_type: string
      entity_id: string
      link_type?: string
      created_by?: string
      confidence_score?: number | null
    }>
  }): Promise<NoteDetail> {
    const payload = await this.request<unknown>(SARA_API_PATHS.notes.list, {
      method: 'POST',
      body: JSON.stringify({
        title: body.title,
        initial_markdown: body.initialMarkdown ?? '',
        note_folder_id: body.noteFolderId ?? null,
        links: body.links,
      }),
    })
    return normalizeNoteDetailPayload(payload)
  }

  async updateNote(
    noteId: string,
    body: {
      title?: string
      status?: string
      pinned?: boolean
      noteFolderId?: string | null
    }
  ): Promise<NoteDetail> {
    const payload = await this.request<unknown>(SARA_API_PATHS.notes.detail(noteId), {
      method: 'PATCH',
      body: JSON.stringify({
        title: body.title,
        status: body.status,
        pinned: body.pinned,
        note_folder_id: body.noteFolderId,
      }),
    })
    return normalizeNoteDetailPayload(payload)
  }

  async updateNoteContent(noteId: string, markdown: string): Promise<NoteDetail> {
    const payload = await this.request<unknown>(`${SARA_API_PATHS.notes.detail(noteId)}/content`, {
      method: 'PUT',
      body: JSON.stringify({ markdown }),
    })
    return normalizeNoteDetailPayload(payload)
  }

  async listContacts(params?: {
    search?: string
    page?: number
    pageSize?: number
  }): Promise<CollectionPage<Contact>> {
    const search = new URLSearchParams()
    if (params?.search) search.set('search', params.search)
    if (typeof params?.page === 'number') search.set('page', String(params.page))
    if (typeof params?.pageSize === 'number') search.set('pageSize', String(params.pageSize))
    const response = await this.request<unknown>(
      `${SARA_API_PATHS.contacts.list}${search.toString() ? `?${search}` : ''}`,
      { method: 'GET' }
    )
    return toCollectionPage<Contact>(response)
  }

  async getContact(contactId: string): Promise<Contact> {
    return this.request(SARA_API_PATHS.contacts.detail(contactId), { method: 'GET' }, ContactSchema)
  }

  async listCompanies(): Promise<CollectionPage<Company>> {
    const response = await this.request<unknown>(SARA_API_PATHS.companies.list, { method: 'GET' })
    return toCollectionPage<Company>(response)
  }

  async getCompany(companyId: string): Promise<Company> {
    return this.request(
      SARA_API_PATHS.companies.detail(companyId),
      { method: 'GET' },
      CompanySchema
    )
  }

  async listAssets(params?: {
    search?: string
    entityType?: string
    entityId?: string
  }): Promise<CollectionPage<Asset>> {
    const search = new URLSearchParams()
    if (params?.search) search.set('search', params.search)
    if (params?.entityType) search.set('entity_type', params.entityType)
    if (params?.entityId) search.set('entity_id', params.entityId)
    const response = await this.request<unknown>(
      `${SARA_API_PATHS.assets.list}${search.toString() ? `?${search}` : ''}`,
      { method: 'GET' }
    )
    return toCollectionPage<Asset>(response)
  }

  async initAssetUpload(input: {
    filename: string
    mime: string
    size: number
    title?: string
    description?: string
    entityLinks?: Array<{ entity_type: string; entity_id: string }>
  }) {
    return this.request(
      SARA_API_PATHS.assets.initUpload,
      {
        method: 'POST',
        body: JSON.stringify({
          filename: input.filename,
          mime: input.mime,
          size: input.size,
          title: input.title,
          description: input.description,
          entity_links: input.entityLinks,
        }),
      },
      z.unknown()
    )
  }

  async finalizeAssetUpload(input: {
    assetId: string
    assetVersionId: string
    actualSize: number
    checksum?: string
    detectedMime?: string
  }) {
    return this.request(
      SARA_API_PATHS.assets.finalizeUpload,
      {
        method: 'POST',
        body: JSON.stringify({
          asset_id: input.assetId,
          asset_version_id: input.assetVersionId,
          actual_size: input.actualSize,
          checksum: input.checksum,
          detected_mime: input.detectedMime,
        }),
      },
      z.unknown()
    )
  }
}

export function createSaraApiClient(config: SaraApiClientConfig): SaraApiClient {
  return new SaraApiClient(config)
}

export {
  ApiErrorEnvelopeSchema,
  AuthLoginResponseSchema,
  AuthMeResponseSchema,
  AssetSchema,
  ChatCommandRequestSchema,
  ChatMessageSchema,
  ChatStreamRequestSchema,
  ChatThreadSchema,
  CompanySchema,
  ContactSchema,
  CoreEngineResultSchema,
  NoteSchema,
  SARA_API_PATHS,
  TaskSchema,
  TenantSchema,
  toCollectionPage,
}
