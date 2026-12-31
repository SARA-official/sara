// Read current owner settings and user instructions on the caller's authenticated DB connection.
// chatSource.ts owns source admission. No archived turn text, privileged client or prompt pin is used.
// Call inside one registered read snapshot. Dispatch must recheck mutable authority before use.
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { chatTurnOwnership, type ChatSourceKey } from './chatSource'
import { readChatMemoryInstructions, type BesideSnapshot } from './chatMemoryInstructions'

type OwnerPrompt = {
  id: string
  profile_id: string
  version: number
  content: string
  scope: 'tenant_default' | 'selected_profile'
}
type Settings = { profile_readable: boolean; prompts: OwnerPrompt[] }

export async function readChatInstructions(db: Kysely<Database>, key: ChatSourceKey, beside?: BesideSnapshot,
  knownRevision?: string) {
  const { rows } = await sql<Settings>`
    WITH binding AS (
      SELECT a.personality_profile_id
      FROM public.chat_turn t
      JOIN public.agent a ON a.tenant_id = t.tenant_id AND a.id = t.agent_id
      WHERE t.id = ${key.turnId}::uuid AND t.tenant_id = ${key.tenantId}::uuid
        AND t.requested_by_user_id = ${key.actorId}::uuid AND t.thread_id = ${key.threadId}::uuid
        AND t.user_message_id = ${key.messageId}::uuid AND t.agent_session_id = ${key.sessionId}::uuid
        AND t.agent_id = ${key.agentId}::uuid AND t.cancel_requested_at IS NULL
        AND t.tenant_id = public.app_current_tenant_id() AND t.requested_by_user_id = public.app_current_user_id()
        AND ${chatTurnOwnership}
    ), profiles AS (
      SELECT p.id, 'tenant_default'::text AS scope FROM public.prompt_profiles p
      WHERE p.tenant_id = ${key.tenantId}::uuid AND p.is_default
        AND EXISTS (SELECT FROM binding)
      UNION ALL
      SELECT p.id, 'selected_profile'::text FROM public.prompt_profiles p JOIN binding b ON p.id = b.personality_profile_id
      WHERE p.tenant_id = ${key.tenantId}::uuid AND NOT p.is_default
    ), prompts AS (
      SELECT DISTINCT ON (p.id) s.id, p.id AS profile_id, s.version, s.content, p.scope
      FROM profiles p JOIN public.system_prompts s ON s.profile_id = p.id
      WHERE s.tenant_id = ${key.tenantId}::uuid AND s.is_active
      ORDER BY p.id, s.version DESC
    )
    SELECT (b.personality_profile_id IS NULL OR EXISTS (SELECT FROM public.prompt_profiles p
      WHERE p.tenant_id = ${key.tenantId}::uuid AND p.id = b.personality_profile_id)) AS profile_readable,
      COALESCE((SELECT jsonb_agg(to_jsonb(p) ORDER BY CASE p.scope WHEN 'tenant_default' THEN 0 ELSE 1 END)
        FROM prompts p), '[]'::jsonb) AS prompts
    FROM binding b
  `.execute(db)
  const settings = rows[0]
  if (rows.length !== 1 || !settings?.profile_readable) throw new Error('CHAT_START_SETTINGS_UNAVAILABLE')
  const memory = await readChatMemoryInstructions(db, key, beside, knownRevision)
  const ownerRules = settings.prompts.length ? [
    '# Owner-authored system prompts',
    ...settings.prompts.map(prompt => [
      `## ${prompt.scope}`,
      prompt.content,
    ].join('\n')),
  ].join('\n') + '\n' : ''
  return Object.freeze({ ...memory, ownerRules, key: Object.freeze({ ...key }),
    ownerPromptStatus: settings.prompts.length ? 'available' as const : 'absent' as const,
    ownerPrompts: Object.freeze(settings.prompts.map(({ content, ...ref }) => Object.freeze({
      ...ref, bytes: Buffer.byteLength(content, 'utf8'),
    }))),
  })
}
