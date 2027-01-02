import { randomUUID } from 'node:crypto'
import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { sql } from 'kysely'
import { z } from 'zod'
import { getDatabase } from '../config/database'
import { readChatMessageIds } from '../services/chat/chatMessageContext'
import { chatService } from '../services/ChatService'
import { runFailedSemanticFields } from '../services/chat/chatSemanticMessages'
import { requireAuth } from '../middleware/auth'
import {
  requirePlatformDiagnostics,
  requireWorkspaceIntegrationCredentials,
} from '../middleware/settingsCapabilities'
import { createProfiledAIService } from '../services/AIService'
import { markdownToTelegramHtml } from '../services/telegram/markdownToTelegramHtml'
import { persistentAIWorkloadResolver } from '../ai-runtime/workloads'
import { providerFetch } from '../services/providerEgress'
import {
  resolveTelegramTenantBinding,
  telegramTenantCredentialService,
} from '../services/TelegramTenantCredentialService'
import { runWithDatabaseTenantContext } from '../services/DatabaseTenantContext'

type ChatMapRow = { thread_id: string }
type UpdateInsertRow = { id: string }
const telegramUpdateSchema = z.object({
  update_id: z.number().int().nonnegative(),
  message: z
    .object({
      text: z.string().optional(),
      contact: z
        .object({
          user_id: z.union([z.number().int(), z.string()]).optional(),
          phone_number: z.string().optional(),
        })
        .optional(),
      chat: z.object({
        id: z.union([z.number().int(), z.string()]),
        type: z.string().optional(),
      }),
      from: z
        .object({
          id: z.union([z.number().int(), z.string()]),
          username: z.string().optional(),
        })
        .optional(),
    })
    .optional(),
})

const telegramSettingsSchema = z.object({
  enabled: z.boolean().optional(),
  bot_token: z
    .string()
    .trim()
    .regex(/^\d+:[A-Za-z0-9_-]{20,}$/)
    .max(256)
    .optional(),
  webhook_secret: z
    .string()
    .trim()
    .min(32)
    .max(256)
    .regex(/^[A-Za-z0-9_-]+$/)
    .optional(),
  default_user_id: z.string().uuid().optional().nullable(),
  chat_bindings: z
    .array(
      z.object({
        telegram_chat_id: z.string().min(1),
        telegram_user_id: z.string().min(1).optional().nullable(),
        tenant_id: z.string().uuid().optional(),
        user_id: z.string().uuid(),
      })
    )
    .max(200)
    .optional(),
  security: z
    .object({
      private_chat_only: z.boolean().optional(),
      allowed_usernames: z.array(z.string().min(1)).max(200).optional(),
      allowed_user_ids: z.array(z.string().min(1)).max(500).optional(),
      allowed_chat_ids: z.array(z.string().min(1)).max(500).optional(),
      allowed_phone_numbers: z.array(z.string().min(1)).max(500).optional(),
      deny_message: z.string().max(500).optional(),
    })
    .optional(),
})

function normalizeTelegramId(value: string | number | bigint): string {
  return String(value).trim()
}

function extractCommand(text: string): string | null {
  const trimmed = text.trim()
  if (!trimmed.startsWith('/')) return null
  const firstToken = trimmed.split(/\s+/)[0].toLowerCase()
  if (firstToken === '/new' || firstToken.startsWith('/new@')) return '/new'
  if (firstToken === '/help' || firstToken.startsWith('/help@')) return '/help'
  if (firstToken === '/start' || firstToken.startsWith('/start@')) return '/start'
  return firstToken
}

function onboardingMessage(): string {
  return [
    'Welcome to SARA on Telegram.',
    '',
    'This chat is now connected to one persistent session.',
    '',
    'Commands:',
    '/new - start a fresh session',
    '/help - show command help',
    '',
    'Integration and profile settings are managed in Settings -> Integrations.',
  ].join('\n')
}

function normalizePhone(value: string): string {
  const cleaned = value.trim().replace(/[^\d+]/g, '')
  if (!cleaned) return ''
  return cleaned.startsWith('+') ? cleaned : `+${cleaned}`
}

async function sendTelegramMessage(botToken: string, chatId: string, text: string): Promise<void> {
  try {
    const htmlText = markdownToTelegramHtml((text || '').slice(0, 3500))
    const response = await providerFetch(
      `https://api.telegram.org/bot${botToken}/sendMessage`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          chat_id: chatId,
          text: htmlText,
          parse_mode: 'HTML',
          disable_web_page_preview: true,
        }),
      },
      { serverPurpose: 'telegram_message' }
    )
    if (!response.ok) {
      throw new Error('telegram_provider_rejected_request')
    }
  } catch {
    // Telegram embeds the bot token in the request path. Never propagate a
    // transport error that might contain that URL into Fastify logging.
    throw new Error('Telegram provider request failed')
  }
}

async function upsertVerifiedContact(input: {
  tenantId: string
  userId: string
  telegramUserId: string
  telegramUsername: string | null
  phoneNumber: string
}): Promise<void> {
  const db = getDatabase()
  await sql`
    INSERT INTO integration_telegram_tenant_verified_contact (
      id, tenant_id, user_id, telegram_user_id, telegram_username, phone_number, verified_at, created_at, updated_at
    )
    VALUES (
      gen_random_uuid(),
      ${input.tenantId},
      ${input.userId},
      ${input.telegramUserId},
      ${input.telegramUsername},
      ${input.phoneNumber},
      NOW(),
      NOW(),
      NOW()
    )
    ON CONFLICT (tenant_id, user_id, telegram_user_id)
    DO UPDATE SET
      telegram_username = EXCLUDED.telegram_username,
      phone_number = EXCLUDED.phone_number,
      verified_at = NOW(),
      updated_at = NOW()
  `.execute(db)
}

async function getVerifiedPhoneNumber(input: {
  tenantId: string
  userId: string
  telegramUserId: string
}): Promise<string | null> {
  const db = getDatabase()
  const result = await sql<{ phone_number: string }>`
    SELECT phone_number
    FROM integration_telegram_tenant_verified_contact
    WHERE tenant_id = ${input.tenantId}
      AND user_id = ${input.userId}
      AND telegram_user_id = ${input.telegramUserId}
    LIMIT 1
  `.execute(db)
  return result.rows[0]?.phone_number || null
}

async function createThreadAndMap(
  tenantId: string,
  userId: string,
  chatId: string,
  telegramUserId: string | null
): Promise<string> {
  const db = getDatabase()
  const thread = await chatService.createThread({
    tenant_id: tenantId,
    owner_user_id: userId,
    visibility: 'private',
    context_type: 'none',
    context_id: null,
    detected_entities: [],
    hat_id: null,
    current_mode: 'standard',
    title: 'Telegram chat',
    is_archived: false,
  })

  await sql`
    INSERT INTO integration_telegram_chat_map (
      id, tenant_id, user_id, telegram_chat_id, telegram_user_id, thread_id, is_active, created_at, updated_at
    )
    VALUES (
      gen_random_uuid(),
      ${tenantId},
      ${userId},
      CAST(${chatId} AS bigint),
      ${telegramUserId ? sql`CAST(${telegramUserId} AS bigint)` : sql`NULL`},
      ${thread.id},
      true,
      NOW(),
      NOW()
    )
    ON CONFLICT (tenant_id, telegram_chat_id)
    DO UPDATE SET
      user_id = EXCLUDED.user_id,
      telegram_user_id = EXCLUDED.telegram_user_id,
      thread_id = EXCLUDED.thread_id,
      is_active = true,
      updated_at = NOW()
  `.execute(db)

  return thread.id
}

async function findMappedThread(tenantId: string, chatId: string): Promise<string | null> {
  const db = getDatabase()
  const result = await sql<ChatMapRow>`
    SELECT thread_id
    FROM integration_telegram_chat_map
    WHERE tenant_id = ${tenantId}
      AND telegram_chat_id = CAST(${chatId} AS bigint)
      AND is_active = true
    LIMIT 1
  `.execute(db)
  return result.rows[0]?.thread_id || null
}

export async function buildConversationalTelegramReply(input: {
  tenantId: string
  threadId: string
  userId: string
}): Promise<string> {
  const { execution: runtime, metadata } = await persistentAIWorkloadResolver.resolve({
    workload: 'telegram.conversation',
    userId: input.userId,
    tenantId: input.tenantId,
  })
  const history = await chatService.listMessages(input.threadId, input.tenantId, input.userId)
  const chat = { tenantId: input.tenantId, userId: input.userId, threadId: input.threadId }
  const open = await readChatMessageIds(getDatabase(), chat)
  const trimmed = history.filter((msg) => open.has(msg.id)).slice(-24)
  const recheckSource = async () => {
    const now = await readChatMessageIds(getDatabase(), chat)
    if (trimmed.some((msg) => !now.has(msg.id))) throw new Error('CHAT_SOURCE_WITHDRAWN')
  }
  const aiService = await createProfiledAIService(
    {
      recheckSource,
      tenantId: input.tenantId,
      actorUserId: input.userId,
      workload: 'telegram.conversation',
      runtimeKey: 'telegram.conversation',
      resolvedProvider: runtime.provider_name,
      credentialId: runtime.credentialId,
      provider: runtime.provider === 'anthropic' ? 'anthropic' : 'openai',
      apiKey: runtime.apiKey,
      model: runtime.model,
      baseURL: runtime.baseURL || undefined,
      maxTokens: runtime.maxTokens ?? undefined,
    },
    {
      profileRuntimeKey: metadata.runtime_key,
      runtimeContext: {
        tenant_id: input.tenantId,
        user_id: input.userId,
        thread_id: input.threadId,
        runtime_key: 'telegram.conversation',
        lane: 'chat',
        trace_id: randomUUID(),
      },
    }
  )
  const messages = trimmed.map((msg) => ({
    // What the server wrote is never a statement of the assistant.
    role: msg.role === 'system' ? 'user' : msg.role,
    content: msg.role === 'system' ? `[Server, not from the user] ${msg.content || ''}` : msg.content || '',
  }))

  const completion = await aiService.chatCompletion(messages, { type: 'none' }, 'standard')
  const text = (completion.content || '').trim()
  if (text.length > 0) return text
  return 'I did not generate a response yet. Please try again.'
}

export async function telegramIntegrationRoutes(fastify: FastifyInstance) {
  fastify.get(
    '/api/integrations/telegram/status',
    { preHandler: [requireAuth, requireWorkspaceIntegrationCredentials] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      return reply.send(await telegramTenantCredentialService.getStatus(tenantId))
    }
  )

  fastify.patch(
    '/api/integrations/telegram/settings',
    { preHandler: [requireAuth, requireWorkspaceIntegrationCredentials] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const userId = request.user?.id
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!userId || !tenantId) return reply.status(401).send({ error: 'Unauthorized' })

      const parsed = telegramSettingsSchema.safeParse(request.body)
      if (!parsed.success) {
        return reply
          .status(400)
          .send({ error: 'Invalid settings payload', details: parsed.error.issues })
      }
      const body = parsed.data
      const crossTenantBinding = body.chat_bindings?.some(
        (binding) => binding.tenant_id && binding.tenant_id !== tenantId
      )
      if (crossTenantBinding) {
        return reply.status(400).send({ error: 'Telegram bindings must use the active tenant' })
      }

      try {
        const status = await telegramTenantCredentialService.upsertSettings({
          tenantId,
          settings: {
            ...body,
            chat_bindings: body.chat_bindings?.map((binding) => ({
              telegram_chat_id: binding.telegram_chat_id,
              telegram_user_id: binding.telegram_user_id,
              user_id: binding.user_id,
            })),
          },
          audit: {
            actorId: userId,
            actorKind: request.isPlatformAdmin ? 'platform_admin' : 'user',
            requestId: request.id,
            reason: 'workspace_telegram_credential_change',
          },
        })
        return reply.send({ success: true, config: status })
      } catch {
        return reply.status(400).send({
          error: 'Failed to save Telegram credential',
        })
      }
    }
  )

  fastify.delete(
    '/api/integrations/telegram',
    { preHandler: [requireAuth, requireWorkspaceIntegrationCredentials] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const userId = request.user?.id
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!userId || !tenantId) return reply.status(401).send({ error: 'Unauthorized' })

      await telegramTenantCredentialService.deactivate(tenantId, {
        actorId: userId,
        actorKind: request.isPlatformAdmin ? 'platform_admin' : 'user',
        requestId: request.id,
        reason: 'workspace_telegram_credential_delete',
      })

      return reply.send({ success: true })
    }
  )

  fastify.post('/api/integrations/telegram/webhook', async (request, reply) => {
    const headerSecret = request.headers['x-telegram-bot-api-secret-token']
    const providedSecret = Array.isArray(headerSecret) ? headerSecret[0] : headerSecret
    if (!providedSecret) {
      return reply.status(401).send({
        error: { message: 'Missing Telegram webhook secret', code: 'UNAUTHORIZED' },
      })
    }

    const parsed = telegramUpdateSchema.safeParse(request.body)
    if (!parsed.success) {
      return reply.status(400).send({
        error: { message: 'Invalid Telegram update payload', code: 'VALIDATION_ERROR' },
      })
    }

    const webhookCredential =
      await telegramTenantCredentialService.resolveWebhookCredential(providedSecret)
    if (!webhookCredential) {
      return reply.status(401).send({
        error: { message: 'Invalid Telegram webhook secret', code: 'UNAUTHORIZED' },
      })
    }

    return runWithDatabaseTenantContext(
      {
        tenantId: webhookCredential.tenantId,
        userId: null,
        tenantRole: 'member',
        isPlatformAdmin: false,
      },
      async () => {
        const resolved = await telegramTenantCredentialService.loadTenantRuntime(webhookCredential)
        if (!resolved) {
          return reply.status(401).send({
            error: { message: 'Inactive Telegram tenant credential', code: 'UNAUTHORIZED' },
          })
        }

        const update = parsed.data
        const message = update.message
        if (!message) return reply.send({ ok: true, ignored: true })
        const rawText = message.text?.trim()
        if (!rawText) return reply.send({ ok: true, ignored: true })

        const chatId = normalizeTelegramId(message.chat.id)
        const fromUserId = message.from ? normalizeTelegramId(message.from.id) : null
        const fromUsername =
          message.from && (message.from as any).username
            ? String((message.from as any).username)
            : null
        const binding = resolveTelegramTenantBinding(resolved, chatId, fromUserId)
        if (!binding) {
          await sendTelegramMessage(
            resolved.botToken,
            chatId,
            'This Telegram chat is not linked yet. Configure link rules in Settings -> Integrations -> Telegram.'
          )
          return reply.send({ ok: true, ignored: true })
        }

        return runWithDatabaseTenantContext(
          {
            tenantId: binding.tenant_id,
            userId: binding.user_id,
            tenantRole: 'member',
            isPlatformAdmin: false,
          },
          async () => {
            const db = getDatabase()
            const security = resolved.security

            if (security.private_chat_only && message.chat.type !== 'private') {
              return reply.send({ ok: true, ignored: true, reason: 'private_only' })
            }

            if (message.contact?.phone_number && fromUserId && message.contact.user_id) {
              const contactUserId = normalizeTelegramId(message.contact.user_id)
              if (contactUserId === fromUserId) {
                await upsertVerifiedContact({
                  tenantId: binding.tenant_id,
                  userId: binding.user_id,
                  telegramUserId: fromUserId,
                  telegramUsername: fromUsername,
                  phoneNumber: normalizePhone(message.contact.phone_number),
                })
              }
            }

            const allowedUsernames = (security.allowed_usernames || []).map((v) =>
              v.trim().toLowerCase()
            )
            const allowedUserIds = (security.allowed_user_ids || []).map((v) =>
              normalizeTelegramId(v)
            )
            const allowedChatIds = (security.allowed_chat_ids || []).map((v) =>
              normalizeTelegramId(v)
            )
            const allowedPhones = (security.allowed_phone_numbers || []).map((v) =>
              normalizePhone(v)
            )
            const denyMessage =
              security.deny_message && security.deny_message.trim().length > 0
                ? security.deny_message
                : 'You are not allowed to use this bot.'

            const usernameOk =
              allowedUsernames.length === 0 ||
              (fromUsername ? allowedUsernames.includes(fromUsername.trim().toLowerCase()) : false)
            const userIdOk =
              allowedUserIds.length === 0 ||
              (fromUserId ? allowedUserIds.includes(fromUserId) : false)
            const chatIdOk = allowedChatIds.length === 0 || allowedChatIds.includes(chatId)
            let phoneOk = allowedPhones.length === 0
            if (!phoneOk && fromUserId) {
              const verifiedPhone = await getVerifiedPhoneNumber({
                tenantId: binding.tenant_id,
                userId: binding.user_id,
                telegramUserId: fromUserId,
              })
              phoneOk = verifiedPhone
                ? allowedPhones.includes(normalizePhone(verifiedPhone))
                : false
            }

            if (!(usernameOk && userIdOk && chatIdOk && phoneOk)) {
              await sendTelegramMessage(resolved.botToken, chatId, denyMessage)
              return reply.send({ ok: true, ignored: true, reason: 'security_policy' })
            }
            const idempotentInsert = await sql<UpdateInsertRow>`
      INSERT INTO integration_telegram_updates (
        id, tenant_id, update_id, telegram_chat_id, payload, status, created_at
      )
      VALUES (
        gen_random_uuid(),
        ${binding.tenant_id},
        ${update.update_id},
        CAST(${chatId} AS bigint),
        CAST(${JSON.stringify(request.body)} AS jsonb),
        'received',
        NOW()
      )
      ON CONFLICT (tenant_id, update_id)
      DO NOTHING
      RETURNING id
    `.execute(db)

            if (!idempotentInsert.rows[0]?.id) {
              return reply.send({ ok: true, duplicate: true })
            }

            try {
              const command = extractCommand(rawText)
              let threadId = await findMappedThread(binding.tenant_id, chatId)
              const hadThread = Boolean(threadId)

              if (command === '/new' || !threadId) {
                threadId = await createThreadAndMap(
                  binding.tenant_id,
                  binding.user_id,
                  chatId,
                  fromUserId
                )
              }
              if (!threadId) throw new Error('Failed to resolve thread')

              if (command === '/new') {
                const text = ['Started a new chat session.', '', onboardingMessage()].join('\n')
                await chatService.createMessage(
                  threadId,
                  binding.tenant_id,
                  {
                    role: 'system',
                    content: text,
                    reasoning_content: null,
                    used_snippets: [],
                    sources: [{ source: 'telegram_command_new' }],
                    agent_session_id: null,
                    agent_session_run_id: null,
                  },
                  binding.user_id
                )
                await sendTelegramMessage(resolved.botToken, chatId, text)
              } else if (command === '/help' || command === '/start') {
                await sendTelegramMessage(resolved.botToken, chatId, onboardingMessage())
              } else {
                if (!hadThread) {
                  await sendTelegramMessage(resolved.botToken, chatId, onboardingMessage())
                }
                await chatService.createMessage(
                  threadId,
                  binding.tenant_id,
                  {
                    role: 'user',
                    content: rawText,
                    reasoning_content: null,
                    used_snippets: [],
                    sources: [{ source: 'telegram', chat_id: chatId, user_id: fromUserId }],
                    agent_session_id: null,
                    agent_session_run_id: null,
                  },
                  binding.user_id
                )

                // No keyword routing: every plain message goes to the conversational model reply.
                let text: string
                let failed = false
                try {
                  text = await buildConversationalTelegramReply({
                    tenantId: binding.tenant_id,
                    threadId,
                    userId: binding.user_id,
                  })
                } catch {
                  failed = true
                  text =
                    'I could not use the conversational model right now. Ask again in plain language and I will continue from there.'
                }

                await chatService.createMessage(
                  threadId,
                  binding.tenant_id,
                  {
                    // Where no model answered, the server says so in a message of its own.
                    ...(failed ? { role: 'system' as const, ...runFailedSemanticFields('worker_failed') } : { role: 'assistant' as const }),
                    content: text,
                    reasoning_content: null,
                    used_snippets: [],
                    sources: [{ source: 'telegram_response' }],
                    agent_session_id: null,
                    agent_session_run_id: null,
                  },
                  binding.user_id
                )
                await sendTelegramMessage(resolved.botToken, chatId, text)
              }

              await sql`
        UPDATE integration_telegram_updates
        SET status = 'processed', processed_at = NOW(), error = NULL
        WHERE tenant_id = ${binding.tenant_id}
          AND update_id = ${update.update_id}
      `.execute(db)

              return reply.send({ ok: true })
            } catch {
              await sql`
        UPDATE integration_telegram_updates
        SET status = 'failed', processed_at = NOW(), error = 'telegram_webhook_failed'
        WHERE tenant_id = ${binding.tenant_id}
          AND update_id = ${update.update_id}
      `.execute(db)
              fastify.log.error(
                {
                  failure: 'telegram_webhook_failed',
                  telegram_chat_id: chatId,
                  update_id: update.update_id,
                },
                'Telegram webhook failed'
              )
              return reply.status(500).send({
                error: { message: 'Failed to process Telegram update', code: 'INTERNAL_ERROR' },
              })
            }
          }
        )
      }
    )
  })

  fastify.get(
    '/api/integrations/telegram/health',
    { preHandler: [requireAuth, requirePlatformDiagnostics] },
    async (_request, reply) => {
      return reply.send({ ok: true })
    }
  )
}
