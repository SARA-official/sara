// The files of a chat message on their whole way: from the stored attachment to the serialized provider request, and
// from a read of SARA back into the next one. Database, rights, start, broker, dispatch, reader, image view and wire
// are real, also the service that transcribes a recording. The model and the provider of transcripts are scripts, the file
// storage is a map, and the answer is not delivered.
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { Kysely, PostgresDialect, sql } from 'kysely'
import pg from 'pg'
import sharp from 'sharp'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'

type Call = { id: string; name: string; arguments: Record<string, unknown> }
type Round = { content: string; toolCalls: Call[] }
type Part = { type: string; text?: string; image_url?: { url: string } }
type Message = { role: string; content: string | Part[] | null }
const world = vi.hoisted(() => {
  process.env.SARA_RUNTIME_ENVIRONMENT ??= 'dev'
  for (const name of ['TOOL_BROKER_ENABLED', 'TOOL_BROKER_CONNECTOR_READS_ENABLED', 'TOOL_BROKER_SESSIONS_ENABLED', 'CHAT_TOOL_INTENT_RESOLVER_ENABLED',
    'CANONICAL_AGENT_CONTEXT_BUILDER_V2_ENABLED']) process.env[name] = '1'
  return { bytes: new Map<string, Buffer>(), sees: true, rounds: undefined as unknown as Iterator<unknown> | AsyncIterator<unknown>, requests: [] as unknown[][], evidence: undefined as unknown, options: undefined as unknown,
    /** Stored turns read as the release before wrote them: with their pictures, without the list of their files. */
    oldRelease: false,
    key: true, transcribe: undefined as unknown as Mock,
    /** Runs while the files are already written for the first request. */
    whileStarting: undefined as undefined | (() => Promise<unknown>) }
})
vi.mock('../../../lib/auth', async original => ({ ...await original<object>(), getSupabaseServiceClient: () => ({ storage: { listBuckets: async () => ({ data: [{ name: 'assets' }], error: null }), from: () => ({
  download: async (path: string) => world.bytes.has(path) ? { data: new Blob([new Uint8Array(world.bytes.get(path)!)]), error: null } : { data: null, error: { message: 'Object not found' } },
  upload: async (path: string, bytes: Buffer) => { world.bytes.set(path, Buffer.from(bytes)); return { data: {}, error: null } }, remove: async () => ({ data: [], error: null }),
}) } }) }))
vi.mock('../runtime/chatSentTranscriptCodec', async original => {
  const real = await original<typeof import('../runtime/chatSentTranscriptCodec')>()
  return { ...real, decodeTranscript: (...args: Parameters<typeof real.decodeTranscript>) => {
    const stored = real.decodeTranscript(...args)
    return world.oldRelease ? { ...stored, sent_turn: undefined } : stored
  } }
})
vi.mock('../../../services/TenantApiKeyService', async original => ({ ...await original<object>(), tenantApiKeyService: {
  findActiveKeyForProvider: async () => world.key ? { id: '00000000-0000-4000-8000-00000000000a' } : undefined, getTenantApiKey: async () => ({ apiKey: 'test' }) } }))
vi.mock('../../../services/providerEgress', async original => ({ ...await original<object>(), providerFetch: (...args: unknown[]) => world.transcribe(...args) }))
vi.mock('../round/model', async () => {
  const { fromCanonicalAgentMessages } = await import('../../../ai-runtime/messages/messageConversion')
  const { openAIStyleMessages } = await import('../../../ai-runtime/adapters/shared')
  const { serializeCanonicalProviderRequest } = await import('../../../ai-runtime/gateway/ProviderClientDispatcher')
  const protocol = 'openai_chat_completions'
  return { answerIdentity: () => undefined, bindChatModel: async () => ({ modelId: 'script', runtimeKey: 'canonical_agent.chat', seesImages: async () => { await world.whileStarting?.(); return world.sees }, ai: {
    modelReferenceBrokerEnabled: () => true,
    async chatCompletionWithTools({ messages, systemPrompt, chatWire, beforeSend }: { messages: never[]; systemPrompt: string; beforeSend: () => Promise<void>
      chatWire: { freezeTools(tools: string): Promise<string>; persistPrefix(prefix: object): Promise<void> } }) {
      const converted = fromCanonicalAgentMessages([{ role: 'system', content: systemPrompt }, ...messages], { toolReplayMode: 'strict_text_fallback' })
      const toolsJson = await chatWire.freezeTools('[]')
      const { requestBody, messagesJson } = serializeCanonicalProviderRequest({ model: 'script', wire: { ...chatWire, toolsJson },
        providerRequest: { provider: 'tokenplan', protocol, request: { model: 'script', messages: openAIStyleMessages(converted.value) } } })
      await beforeSend()
      await chatWire.persistPrefix({ messagesJson, model: 'script', protocol })
      world.requests.push(JSON.parse(requestBody).messages)
      return { ...(await world.rounds.next()).value as object, servedRuntime: { provider: 'script', model: 'script', promptVersion: 'script' } }
    } } }) }
})
vi.mock('../session', async original => {
  const session = await original<typeof import('../session')>()
  return { ...session, openChatRun: async (input: Parameters<typeof session.openChatRun>[0]) => ({ ...await session.openChatRun(input),
    complete: async (text: string, options: { beforeCommit?: () => Promise<void>; evidence?: unknown }) => {
      await options.beforeCommit?.()
      world.evidence = options.evidence
      world.options = options
      return { status: 'completed', text }
    } }) }
})

import { closeDatabase, getDatabase } from '../../../config/database-runtime'
import { readableAssets } from '../../../db/operations/chatFileRights'
import { readChatFiles } from '../../../db/operations/chatFiles'
import { AssetService } from '../../../services/AssetService'
import { runWithDatabaseTenantContext } from '../../../services/DatabaseTenantContext'
import { resolvePreparedObjectMailboxAccess } from '../../../services/prepared-metadata/PreparedObjectReadService'
import { createEmailMessage, createIntegrationAccount } from '../../../tests/heartbeat/test-fixtures'
import { materializeChatSentTranscript } from '../runtime/chatSentTranscriptStore'
import { runCanonicalTurn } from '../runtime/coordinator'
import { NOTHING_READ, ONLY_FILES_READ } from './firstInput'
import { attachAutoSourcesToChatPayload } from '../runtime/chatSourceAttachment'
import type { AnswerOptions } from '../session'
import { numberPerAnswer } from '../session/answerNumbers'
import { bindKnowledgeCitations } from '../session/knowledgeCitations'

/** The tools that read a PDF, as they answer for one with a password. The machine of the tests need not have them. */
async function withLockedPdfTools<T>(work: () => Promise<T>): Promise<T> {
  const folder = await mkdtemp(join(tmpdir(), 'pdf-tools-')), before = process.env.PATH
  for (const tool of ['pdfinfo', 'pdftotext']) await writeFile(join(folder, tool), '#!/bin/sh\necho "Command Line Error: Incorrect password" >&2\nexit 1\n', { mode: 0o755 })
  process.env.PATH = folder + delimiter + before
  try { return await work() } finally { process.env.PATH = before; await rm(folder, { recursive: true }) }
}

const url = process.env.SARA_TEST_ADMIN_DATABASE_URL
const admin = url ? new Kysely<any>({ dialect: new PostgresDialect({ pool: new pg.Pool({ connectionString: url, max: 2 }) }) }) : null
const exec = (query: ReturnType<typeof sql>) => query.execute(admin!)
const [tenantId, userId, agentId, colleagueId, otherTenantId] = Array.from({ length: 5 }, () => randomUUID()) as [string, string, string, string, string]
const asUser = <T>(work: () => Promise<T>, user = userId) => runWithDatabaseTenantContext({ tenantId, userId: user, tenantRole: 'user', isPlatformAdmin: false }, work)

type Chat = { threadId: string; sessionId: string }
type Stored = { asset: string; version: string }
type FileOptions = { text?: string; bytes?: Buffer; status?: string; blocked?: boolean; deleted?: boolean; tenant?: string; job?: string; error?: string
  owner?: string; checksum?: string; transcript?: boolean }

async function store(name: string, mime: string, { text, bytes, status = 'ready', blocked = false, deleted = false, tenant = tenantId, job, error,
  owner = userId, checksum = randomBytes(32).toString('hex'), transcript = false }: FileOptions = {}): Promise<Stored> {
  const asset = randomUUID(), version = randomUUID(), size = bytes?.length ?? 1234
  await exec(sql`INSERT INTO assets(id,tenant_id,owner_id,title,original_filename,mime,size_bytes,read_only,no_ai_usage,current_version,status,deleted_at)
    VALUES (${asset}::uuid,${tenant}::uuid,${owner}::uuid,${name},${name},${mime},${size},false,${blocked},1,${status},${deleted ? sql`clock_timestamp()` : null})`)
  await exec(sql`INSERT INTO asset_versions(id,asset_id,version_number,storage_bucket,storage_path,filename,mime,size_bytes,checksum,status,created_by,metadata)
    VALUES (${version}::uuid,${asset}::uuid,1,'assets',${version},${name},${mime},${size},${checksum},${status},${owner}::uuid,'{"duration_ms":4000}'::jsonb)`)
  if (text !== undefined) await exec(sql`INSERT INTO asset_text(asset_version_id,text_plain,text_source,coverage_status,content_hash,metadata_json)
    VALUES (${version}::uuid,${text},'unknown',${transcript ? 'complete_for_request' : 'complete'},${createHash('sha256').update(text).digest('hex')},
      ${JSON.stringify(transcript ? { provenance: 'voice_input.transcription', coverage_status: 'complete_for_request', asset_version_id: version } : {})}::jsonb)`)
  if (job) await exec(sql`INSERT INTO asset_processing_jobs(id,tenant_id,asset_id,asset_version_id,job_type,status) VALUES (${randomUUID()}::uuid,${tenant}::uuid,${asset}::uuid,${version}::uuid,'text_extract',${job})`)
  if (error) await exec(sql`INSERT INTO asset_text_extraction_attempt(tenant_id,asset_id,asset_version_id,source,status,quality_state,errors_json)
    VALUES (${tenant}::uuid,${asset}::uuid,${version}::uuid,'pdf_native','failed','failed',${JSON.stringify([error])}::jsonb)`)
  if (bytes) world.bytes.set(version, bytes)
  return { asset, version }
}

/** Blocks for AI, the file itself or the mail it came from. */
const block = (asset: string) => exec(sql`UPDATE assets SET no_ai_usage=true WHERE id=${asset}::uuid`)
const blockMail = (mail: string) => exec(sql`INSERT INTO object_ref(tenant_id,object_type,object_id,owner_user_id,no_ai_usage,source_hash)
  VALUES (${tenantId}::uuid,'email_message',${mail}::uuid,${userId}::uuid,true,'x') ON CONFLICT (tenant_id,object_type,object_id) DO UPDATE SET no_ai_usage=true`)
/** A mail in the mailbox of this user that these files came from. */
async function mailWith(files: Stored[], owner = userId) {
  const account = await createIntegrationAccount(admin!, { tenantId, userId: owner }), mail = await createEmailMessage(admin!, { tenantId, userId: owner, accountId: account })
  for (const { asset } of files) await exec(sql`INSERT INTO asset_sources(id,asset_id,source_provider,source_account_id,source_object_id,source_parent_type,source_parent_id)
    VALUES (${randomUUID()}::uuid,${asset}::uuid,'imap',${account},${mail + asset},'email_message',${mail})`)
  return mail
}
const read = (...signs: string[]): Round => ({ content: '', toolCalls: [{ id: 'call_' + randomUUID(), name: 'workspace_read',
  arguments: { reads: signs.map(sign => ({ domain: 'document', read_mode: 'detail', answer_contract: 'fact', record_ref: sign })) } }] })
const spoken = (text: string) => new Response(JSON.stringify({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify({ text, language: 'de' }) }] } }] }))
const storedText = async ({ version }: Stored) => (await sql<{ text: string }>`SELECT text_plain AS text FROM asset_text WHERE asset_version_id=${version}::uuid`.execute(admin!)).rows[0]?.text
const answer: Round = { content: 'Fertig.', toolCalls: [] }
const textIn = ({ content }: Message) => typeof content === 'string' ? content : (content ?? []).map(part => part.text ?? '').join('\n')
const picturesIn = (messages: Message[]) => messages.flatMap(({ content }) => Array.isArray(content) ? content.flatMap(part => part.image_url?.url ?? []) : [])

/** One turn with these files at its message. Returns what the provider was sent in each round. */
async function say(question: string, files: Stored[] = [], rounds: () => Iterator<Round> | AsyncIterator<Round> = function* () { yield answer }, before?: Chat, sender = 'owner') {
  const { threadId, sessionId } = before ?? { threadId: randomUUID(), sessionId: randomUUID() }, messageId = randomUUID(), turnId = randomUUID()
  if (before) {
    await exec(sql`UPDATE agent_session_run SET finished_at=clock_timestamp(), lease_owner=NULL, lease_expires_at=NULL WHERE session_id=${sessionId}::uuid AND finished_at IS NULL`)
    await exec(sql`UPDATE agent_session SET active_run_id=NULL, status='completed', lock_status='idle', lock_expires_at=NULL WHERE id=${sessionId}::uuid`)
    await exec(sql`UPDATE chat_turn SET status='completed', completed_at=clock_timestamp() WHERE agent_session_id=${sessionId}::uuid AND completed_at IS NULL`)
  } else {
    await exec(sql`INSERT INTO chat_threads(id,tenant_id,owner_user_id,title,visibility) VALUES (${threadId}::uuid,${tenantId}::uuid,${userId}::uuid,'TEST Dateien','private')`)
    await exec(sql`INSERT INTO agent_session(id,tenant_id,session_type,source_entity_type,source_entity_id,agent_id)
      VALUES (${sessionId}::uuid,${tenantId}::uuid,'chat','chat_thread',${threadId}::uuid,${agentId}::uuid)`)
  }
  await exec(sql`INSERT INTO chat_messages(id,thread_id,role,content,created_at,message_params) VALUES (${messageId}::uuid,${threadId}::uuid,'user',${question},clock_timestamp(),
    ${JSON.stringify(sender === 'owner' ? {} : { sender: { class: sender } })}::jsonb)`)
  for (const [order, { asset, version }] of files.entries()) await exec(sql`INSERT INTO chat_message_attachments(tenant_id,message_id,type,ref_id,asset_version_id,filename_snapshot,mime_snapshot,size_bytes_snapshot,display_order)
    SELECT ${tenantId}::uuid,${messageId}::uuid,'asset',a.id,${version}::uuid,a.original_filename,a.mime,a.size_bytes,${order} FROM assets a WHERE a.id=${asset}::uuid`)
  await exec(sql`INSERT INTO chat_turn(id,tenant_id,thread_id,user_message_id,requested_by_user_id,agent_id,agent_session_id,status)
    VALUES (${turnId}::uuid,${tenantId}::uuid,${threadId}::uuid,${messageId}::uuid,${userId}::uuid,${agentId}::uuid,${sessionId}::uuid,'queued')`)
  world.requests.length = 0
  world.rounds = rounds()
  const result = await asUser(() => runCanonicalTurn({ tenantId, agentId, requestedByUserId: userId, source: 'manual', sourceType: 'chat', sourceEntityId: threadId,
    chatThreadId: threadId, chatSourceMessageId: messageId, chatTurnId: turnId, agentSessionId: sessionId } as never)) as { status: string }
  const requests = world.requests as Message[][]
  return { result, requests, // The earlier turns of the chat and then the current message, without the system text.
    first: requests[0] ? requests[0].slice(1).filter(message => typeof message.content === 'string').map(textIn).join('\n') : '', at: { threadId, sessionId, messageId } }
}

describe.skipIf(!url)('the files of a chat message', () => {
  let door: Buffer
  beforeAll(async () => {
    door = await sharp({ create: { width: 40, height: 30, channels: 3, background: 'red' } }).png().toBuffer()
    await exec(sql`INSERT INTO tenant(id,name) VALUES (${tenantId}::uuid,'TEST Dateien'),(${otherTenantId}::uuid,'TEST Fremd')`)
    await exec(sql`INSERT INTO tenant_settings(tenant_id,key,value) VALUES (${tenantId}::uuid,'ai_runtime','{"chat_tool_surface":"two_rail","voice_input_model":"gemini-3.8-flash"}'::jsonb),
      (${tenantId}::uuid,'chat.memory_pass','{"enabled":true}'::jsonb)`)
    for (const [id, name] of [[userId, 'Owner'], [colleagueId, 'Colleague']] as const) {
      const email = id + '@test.example.com'
      await exec(sql`INSERT INTO auth.users(id,aud,role,email,encrypted_password) VALUES (${id}::uuid,'authenticated','authenticated',${email},'x')`)
      await exec(sql`INSERT INTO user_profiles(id,user_id,email,full_name,tenant_id,role) VALUES (${id}::uuid,${id}::uuid,${email},${name},${tenantId}::uuid,'user') ON CONFLICT DO NOTHING`)
      await exec(sql`UPDATE user_profiles SET tenant_id=${tenantId}::uuid, is_active=true WHERE user_id=${id}::uuid`)
      await exec(sql`INSERT INTO user_roles(tenant_id,user_id,role) VALUES (${tenantId}::uuid,${id}::uuid,'user') ON CONFLICT DO NOTHING`)
    }
    await exec(sql`INSERT INTO agent(id,tenant_id,name,role,agent_key,display_name) VALUES (${agentId}::uuid,${tenantId}::uuid,'files','communicator',${'own-' + agentId},'SARA')`)
    const evidence = JSON.stringify({ schema: 'sara.toolbroker.rollout-decision-evidence.v1', transition: {
      operator_activation_opt_in: true, operator_activation_allowed: true, operator_activation_scorecard_required: false,
      target_scorecard_required: false, legal_transition: true, operator_activation_target_stage: 'default' } })
    for (const [capability, version] of [['workspace.read', '2.0.0'], ['sara.document.retrieval', '1.0.0']])
      await exec(sql`INSERT INTO tool_broker_capability_rollout_decision(tenant_id,capability_id,capability_version,idempotency_key,to_stage,decision,reason,evidence_json,decision_hash)
        VALUES (${tenantId}::uuid,${capability},${version},${randomUUID()},'default','applied','Files fixture',${evidence}::jsonb,${randomBytes(32).toString('hex')})`)
    const { PolicyService } = await import('../../../services/PolicyService')
    await asUser(() => new PolicyService().ensureDefaultPolicy(tenantId))
  })
  beforeEach(() => { world.oldRelease = false; world.sees = true; world.key = true; world.evidence = undefined; world.whileStarting = undefined; world.transcribe = vi.fn(async () => spoken('Der Schlüssel liegt unter der Matte.')) })
  afterAll(async () => { vi.restoreAllMocks(); await admin?.destroy(); await closeDatabase() })

  it('reach SARA with their content, and a later question still finds them', async () => {
    const picture = await store('tuer.png', 'image/png', { bytes: door })
    const pdf = await store('vertrag.pdf', 'application/pdf', { text: 'Kündigungsfrist: sieben Wochen\n# Anhang' })
    const table = await store('preise.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', { text: 'Artikel\tPreis\nBirne ab12cd34ef56\t4711 €' })
    const recording = await store('diktat.m4a', 'audio/x-m4a', { text: 'Das Treffen ist am Donnerstag.' })
    const dataUrl = 'data:image/png;base64,' + door.toString('base64')
    const { result, requests, first, at } = await say('Was steht in den Dateien?', [picture, pdf, table, recording])
    expect(result, first).toMatchObject({ status: 'completed' })
    expect(first).toContain('### [1] `tuer.png` · image · ' + door.length + ' bytes · datei_1\nYou see this image after the current message.')
    expect(picturesIn(requests[0]!)).toEqual([dataUrl])
    expect(first).toContain('### [2] `vertrag.pdf` · PDF · 1 kB · datei_2\nWhole stored text, 39 characters, nothing is left to open.\n> Kündigungsfrist: sieben Wochen\n> # Anhang')
    // What the user asks about is not masked, also when it looks like a technical number.
    expect(first).toContain('· table · 1 kB · datei_3\nWhole stored text, 39 characters, nothing is left to open.\n> Artikel\tPreis\n> Birne ab12cd34ef56\t4711 €')
    expect(first).toContain('### [4] `diktat.m4a` · audio recording · 1 kB · datei_4\nWhole transcript, 30 characters, nothing is left to open.\n> Das Treffen ist am Donnerstag.')
    expect(first.endsWith('## Current user message\nWas steht in den Dateien?')).toBe(true)
    expect(first).toContain(ONLY_FILES_READ)
    expect(first).not.toMatch(/Nothing from the workspace|To open a file/)
    for (const { asset, version } of [picture, pdf, table, recording]) expect(JSON.stringify(requests)).not.toMatch(new RegExp(asset + '|' + version))
    expect(world.evidence).toMatchObject({ sourceRefs: [picture, pdf, table, recording].map(file => 'asset:' + file.asset) })
    // The memory pass gets the words of the user apart from the picture, and never the pixels.
    const { rows: [block] } = await sql<{ id: string; metadata: unknown }>`SELECT id, metadata FROM agent_session_context_block
      WHERE session_id=${at.sessionId}::uuid AND block_type='chat_sent_transcript'`.execute(admin!)
    const kept = await asUser(() => materializeChatSentTranscript(getDatabase(), { tenantId, sessionId: at.sessionId }, block!))
    expect(kept.messages[0]).toEqual({ role: 'user', content: 'Was steht in den Dateien?' })
    expect(kept.messages[1]).toMatchObject({ role: 'user', image_ref: { asset_id: picture.asset, asset_version_id: picture.version } })
    expect(kept.message_metadata.map((origin: { provenance: string }) => origin.provenance)).toEqual(['user_input', 'runtime_context'])
    expect(JSON.stringify(kept)).not.toContain(door.toString('base64'))

    // The next question sees them again. Nothing has to be opened for it.
    const next = await say('Und nun?', [], undefined, at)
    expect(next.result, next.first).toMatchObject({ status: 'completed' })
    expect(next.first).toContain('## Files attached to the current message')
    expect(next.first).not.toContain('## Files attached to the message before')
    expect(next.first).toContain('Whole stored text, 39 characters, nothing is left to open.\n> Kündigungsfrist: sieben Wochen')
    expect(next.first).not.toMatch(/Files from earlier messages|To open a file/)
    expect(picturesIn(next.requests[0]!)).toEqual([dataUrl])
    expect(world.evidence).toMatchObject({ sourceRefs: expect.arrayContaining(['asset:' + pdf.asset]) })

    // The recognition of its text failed meanwhile. The picture itself is still there.
    await exec(sql`UPDATE asset_versions SET status='failed' WHERE id=${picture.version}::uuid`)
    const later = await say('Welche Farbe hat die Tür, und wie lange ist die Frist?', [], function* () { yield read('datei_1', 'datei_2'); yield answer }, at)
    expect(later.result, later.first).toMatchObject({ status: 'completed' })
    expect(later.first).toContain('`tuer.png` · image · ')
    expect(later.first).toContain('Kündigungsfrist')
    expect(later.first).not.toContain('## Files from earlier messages')
    expect(picturesIn(later.requests[0]!)).toEqual([dataUrl])
    expect(picturesIn(later.requests[1]!)).toEqual([dataUrl])
    expect(later.requests[1]!.map(textIn).join('\n')).toContain('Kündigungsfrist: sieben Wochen')
  })

  it.each([['blocked for AI', (file: Stored) => block(file.asset)],
    ['deleted', (file: Stored) => exec(sql`UPDATE assets SET deleted_at=clock_timestamp(), status='deleted' WHERE id=${file.asset}::uuid`)],
    ['private to somebody else', async (file: Stored) => { await mailWith([file], colleagueId) }]] as const)(
    'show the picture of a turn from before the saved file list again, until it is %s', async (_, close) => {
      const picture = await store('bild.png', 'image/png', { bytes: door }), dataUrl = 'data:image/png;base64,' + door.toString('base64')
      const { at } = await say('Was ist das?', [picture])
      await say('Und sonst?', [], undefined, at)
      // Turns of the release before kept the picture and no list of their files.
      world.oldRelease = true
      const next = await say('Welche Farbe hat es?', [], undefined, at)
      expect(next.result, next.first).toMatchObject({ status: 'completed' })
      expect(picturesIn(next.requests[0]!)).toEqual([dataUrl])
      expect(next.first).not.toContain('earlier image')
      await close(picture)
      const later = await say('Und jetzt?', [], undefined, at)
      expect(later.result, later.first).toMatchObject({ status: 'completed' })
      expect(picturesIn(later.requests[0]!)).toEqual([])
      expect(later.first).toContain('[One earlier image is not shown here. To look at it, find the file with workspace_read')
      expect(later.first).not.toContain('bild.png')
    })

  it('stay in the turn they came with, once and openable by their sign, after that turn failed', async () => {
    const notes = await store('notizen.txt', 'text/plain', { text: 'Der Schlüssel hängt am Haken sieben.' })
    const failed = await say('Hier', [notes], function* () { throw new Error('provider down') })
    expect(failed.result.status).not.toBe('completed')
    // Every later request holds the content where it was sent, once, with its sign.
    const next = await say('Und?', [], undefined, failed.at)
    expect(next.first.split('Der Schlüssel hängt am Haken sieben.')).toHaveLength(2)
    expect(next.first).not.toContain('## Files attached to the message before')
    const later = await say('Welcher Haken?', [], function* () { yield read('datei_1'); yield answer }, failed.at)
    expect(later.result, later.first).toMatchObject({ status: 'completed' })
    expect(later.first).toMatch(/`notizen\.txt` · text file · [^\n]*datei_1/)
    expect(later.first.split('Der Schlüssel hängt am Haken sieben.')).toHaveLength(2)
    expect(later.requests[1]!.map(textIn).join('\n')).toContain('Der Schlüssel hängt am Haken sieben.')
  })

  it('of the message before keep their full original text and leave the context on withdrawal', async () => {
    const long = await store('alt.txt', 'text/plain', { text: 'a'.repeat(20_000) }), locked = await store('zu.pdf', 'application/pdf', { error: 'Command Line Error: Incorrect password' })
    const { at } = await say('Eins', [long, locked]), filling = await store('neu.txt', 'text/plain', { text: 'n'.repeat(23_000) })
    const second = await say('Zwei', [filling], undefined, at)
    expect(second.first).toContain('Whole stored text, 23000 characters')
    expect(second.first).toContain('Whole stored text, 20000 characters')
    expect(second.first).toMatch(/`zu\.pdf` · PDF .*\nIt is protected by a password\. Only a copy without one can be read\./)
    const third = await say('Drei', [], async function* () { await block(filling.asset); yield answer; yield answer }, at)
    expect(third.first).toContain('Whole stored text, 23000 characters')
    expect(third.result).toMatchObject({ status: 'completed' })
    expect(third.requests[1]!.map(textIn).join('\n')).not.toContain('neu.txt')
    expect(third.requests[1]!.map(textIn).join('\n')).toContain('Whole stored text, 20000 characters')
  })

  it('carry a number that the answer links, and the next turn still knows that answer', async () => {
    const file = await store('zahlen.txt', 'text/plain', { text: 'Summe 4711' }), { first, at } = await say('Summe?', [file], function* () { yield { content: 'Es sind 4711 [1].', toolCalls: [] } })
    expect(first).toContain('### [1] `zahlen.txt`')
    expect(first).toContain('Cite a file by the number in its heading, for example "[1]".')
    const { sources, citationSelections, referenceStore } = world.options as AnswerOptions
    const bound = bindKnowledgeCitations(sources!, referenceStore!.currentTurnWorkspaceSources, citationSelections)
    const { sources: cards } = attachAutoSourcesToChatPayload({ content: 'Es sind 4711 [1].', sources: bound }, referenceStore!)
    expect(cards).toEqual([expect.objectContaining({ title: 'zahlen.txt', entity_id: 'asset:' + file.asset, url: expect.stringContaining('/dam?asset=' + file.asset) })])
    const reply = randomUUID(), stored = JSON.stringify(numberPerAnswer({ content: '', sources: cards as unknown[] }, citationSelections).sources)
    await exec(sql`INSERT INTO chat_messages(id,thread_id,role,content,sources,chat_turn_id,agent_session_run_id,created_at)
      SELECT ${reply}::uuid,t.thread_id,'assistant','Es sind 4711 [1].',${stored}::jsonb,t.id,r.id,clock_timestamp() FROM chat_turn t JOIN agent_session_run r ON r.chat_turn_id=t.id WHERE t.user_message_id=${at.messageId}::uuid`)
    await exec(sql`UPDATE chat_turn SET final_message_id=${reply}::uuid WHERE user_message_id=${at.messageId}::uuid`)
    const next = await say('Sicher?', [], undefined, at)
    expect(next.requests[0]!.some(message => message.role === 'assistant' && textIn(message) === 'Es sind 4711 [1].')).toBe(true)
    expect(next.first).toContain('### [1] `zahlen.txt`')
    await block(file.asset)
    expect(JSON.stringify((await say('Und jetzt?', [], undefined, at)).requests)).not.toContain('4711')
  })

  it('reach SARA unchanged, and so does what the user typed', async () => {
    const id = randomUUID(), json = '{"customer_id": "K-4711", "record_ref": "datei_1", "open": 5"}'
    const { first, at } = await say('Was heißt "record_ref": "datei_1" und ' + id + '?', [await store('kunde.json', 'application/json', { text: json })])
    expect(first).toContain('\n> ' + json)
    expect(first.endsWith('\nWas heißt "record_ref": "datei_1" und ' + id + '?')).toBe(true)
    expect((await say('Und?', [], undefined, at)).first).toContain('\nWas heißt "record_ref": "datei_1" und ' + id + '?')
  })

  it('are read right after the upload by the job that waits for it, once, and a password is known at once', async () => {
    const sheet = await store('frisch.csv', 'text/csv', { bytes: Buffer.from('Ort;Zahl\nLinz;77\n'), status: 'processing', job: 'pending' })
    const locked = await store('neutral.pdf', 'application/pdf', { bytes: Buffer.from('locked'), status: 'processing', job: 'pending' })
    const service = () => new AssetService(getDatabase())
    await withLockedPdfTools(() => asUser(() => Promise.all([sheet, sheet, locked].map(({ version }) => service().runUploadTextJobNow({ tenantId, assetVersionId: version })))))
    const { rows } = await sql<{ status: string; tries: number }>`SELECT j.status, count(a.id)::int AS tries FROM asset_processing_jobs j LEFT JOIN asset_text_extraction_attempt a ON a.asset_processing_job_id=j.id
      WHERE j.asset_version_id=ANY(${[sheet.version, locked.version]}::uuid[]) GROUP BY j.id`.execute(admin!)
    expect(rows).toEqual([{ status: 'completed', tries: 1 }, { status: 'completed', tries: 1 }])
    const { first } = await say('Was steht da?', [sheet, locked])
    expect(first).toContain('nothing is left to open.\n> Ort;Zahl\n> Linz;77')
    expect(first).toContain('It is protected by a password. Only a copy without one can be read. Its content is unknown to you.')
    // A large table would be parsed in the process that answers all requests. It waits for the background pass as before.
    const large = await store('gross.csv', 'text/csv', { bytes: Buffer.alloc(70_000, 'a;b\n'), status: 'processing', job: 'pending' })
    await asUser(() => service().runUploadTextJobNow({ tenantId, assetVersionId: large.version }))
    expect(await storedText(large)).toBeUndefined()
    // The same reason when it is opened before any job ran.
    const unread = await store('anders.pdf', 'application/pdf', { bytes: Buffer.from('locked') })
    const opened = await withLockedPdfTools(() => say('Lies', [unread], function* () { yield read('datei_1'); yield answer }))
    expect(textIn(opened.requests[1]!.at(-1)!)).toContain('It is protected by a password. Only a copy without one can be read.')
  })

  it('are named with the reason when they cannot be read, and read when SARA opens them', async () => {
    const fresh = await store('neu.csv', 'text/csv', { bytes: Buffer.from('Ort;Zahl\nLinz;77\n'), status: 'processing', job: 'pending' })
    const files = [fresh, await store('geheim.pdf', 'application/pdf', { error: 'Command Line Error: Incorrect password' }),
      await store('kaputt.png', 'image/png', { bytes: Buffer.from('no picture') }), await store('stumm.mp3', 'audio/mpeg')]
    const { result, requests, first } = await say('Was steht da?', files, function* () { yield read('datei_1'); yield answer })
    expect(result, first).toMatchObject({ status: 'completed' })
    expect(first).toContain('### `neu.csv` · table · 17 bytes · datei_1\nIts text is still being extracted. Open the file now, that reads it from the original.')
    expect(first).toContain('· datei_2\nIt is protected by a password. Only a copy without one can be read. Its content is unknown to you. Tell the user so and why.')
    expect(first).toContain('· datei_3\nThe image could not be opened, so you do not see it.')
    expect(first).toContain('· datei_4\nIt has no transcript yet. Open the file now, that transcribes it.')
    expect(requests[1]!.map(textIn).join('\n')).toContain('Linz;77')
  })

  it('counts what of a long text is not shown, and the rest stays readable', async () => {
    const long = await store('lang.pdf', 'application/pdf', { text: 'ä'.repeat(30_000) + 'ENDE' })
    const { first } = await say('Wie endet es?', [long, await store('kurz.txt', 'text/plain', { text: 'kurz' })])
    expect(first).toContain('characters 1 to 23996 of 30004. 6008 more are not shown here. To read them open the file: it starts again at the first character, page "next" leads on to them.')
    expect(first).toContain('Whole stored text, 4 characters, nothing is left to open.\n> kurz')
  })

  it('says that the model cannot look at images, and gives the recognised text', async () => {
    world.sees = false
    const { first, requests } = await say('Was siehst du?', [await store('beleg.png', 'image/png', { bytes: door, text: 'Summe 42,10' })])
    expect(first).toContain('You cannot look at images with the model that is answering now, so you do not see it.\nWhole recognised text, 11 characters, nothing is left to open.\n> Summe 42,10')
    expect(picturesIn(requests[0]!)).toEqual([])
  })

  it('stay closed when they are blocked, deleted or not for this user, also their names', async () => {
    await createIntegrationAccount(admin!, { tenantId, userId })
    const theirs = await store('geheim-post.pdf', 'application/pdf', { text: 'GEHEIMTEXT' })
    await mailWith([theirs], colleagueId)
    const files = [await store('geheim-gesperrt.png', 'image/png', { bytes: door, text: 'GEHEIMTEXT', blocked: true }), await store('geheim-geloescht.pdf', 'application/pdf', { text: 'GEHEIMTEXT', deleted: true }),
      await store('geheim-fremd.pdf', 'application/pdf', { text: 'GEHEIMTEXT', tenant: otherTenantId }), theirs]
    const { result, requests, first, at } = await say('Was steht da?', files)
    expect(result, first).toMatchObject({ status: 'completed' })
    expect(first).toContain('4 attached files are withheld from you: deleted, excluded from AI use or not readable for this user.')
    expect(first).not.toContain('datei_')
    expect(JSON.stringify(requests)).not.toMatch(/geheim/i)
    expect(picturesIn(requests[0]!)).toEqual([])
    const later = await say('Und jetzt?', [], undefined, at)
    expect(later.first).toContain('4 more are withheld')
    expect(JSON.stringify(later.requests)).not.toMatch(/geheim/i)
    // The chat itself belongs to one user.
    const open = await say('Offen', [await store('offen.txt', 'text/plain', { text: 'offen' })])
    const scope = { tenantId, threadId: open.at.threadId, userId }
    expect((await asUser(() => readChatFiles(getDatabase(), scope, open.at.messageId)))?.current).toHaveLength(1)
    expect(await asUser(() => readChatFiles(getDatabase(), { ...scope, userId: colleagueId }, open.at.messageId), colleagueId)).toBeNull()
  })

  it('end the turn without an answer when one is blocked while the model writes', async () => {
    const file = await store('vertrag.pdf', 'application/pdf', { text: 'Inhalt' })
    const { result } = await say('Was steht da?', [file], async function* () { await block(file.asset); yield answer })
    expect(result).toMatchObject({ status: 'failed' })
    expect(world.evidence).toBeUndefined()
  })

  it('stay closed with the mail they came from, as the document reader keeps them', async () => {
    const files = [await store('geheim.pdf', 'application/pdf', { text: 'GEHEIMTEXT' }), await store('geheim.png', 'image/png', { bytes: door })], mail = await mailWith(files)
    const open = await say('Was steht da?', files)
    expect(open.first).toContain('> GEHEIMTEXT')
    expect(picturesIn(open.requests[0]!)).toHaveLength(1)
    expect(world.evidence).toMatchObject({ sourceRefs: expect.arrayContaining(['email_message:' + mail]) })
    // Another mail still has the first file. One blocked mail is enough, for the reader and here.
    await mailWith([files[0]!])
    world.evidence = undefined
    const during = await say('Was steht da?', files, async function* () { await blockMail(mail); yield answer })
    expect(during.result).toMatchObject({ status: 'failed' })
    expect(world.evidence).toBeUndefined()
    const shut = await say('Was steht da?', files, function* () { yield read('asset:' + files[0]!.asset); yield answer })
    expect(shut.first).toContain('2 attached files are withheld from you')
    expect(shut.first).toContain(NOTHING_READ)
    expect(shut.requests[1]!.map(textIn).join('\n')).toContain('Read denied')
    expect(JSON.stringify(shut.requests)).not.toMatch(/geheim/i)
    expect(shut.requests.flatMap(picturesIn)).toEqual([])
  })

  it('are shown exactly when the document reader reads them', async () => {
    const mine = await createIntegrationAccount(admin!, { tenantId, userId }), theirs = await createIntegrationAccount(admin!, { tenantId, userId: colleagueId })
    const mail = async (asset: string, owner = userId) => {
      const id = await createEmailMessage(admin!, { tenantId, userId: owner, accountId: owner === userId ? mine : theirs })
      await exec(sql`INSERT INTO asset_sources(asset_id,source_provider,source_object_id,source_parent_type,source_parent_id) VALUES (${asset}::uuid,'imap',${id + asset},'email_message',${id})`)
      return id
    }
    const directory = (id: string, change: ReturnType<typeof sql>) => blockMail(id).then(() => exec(sql`UPDATE object_ref SET no_ai_usage=false, ${change} WHERE object_id=${id}::uuid`))
    const cases: [string, boolean, (asset: string) => Promise<unknown>][] = [
      ['no mail', true, async () => {}],
      ['an own mail', true, asset => mail(asset)],
      ['the mail of a colleague', false, asset => mail(asset, colleagueId)],
      ['an own mail and one of a colleague', true, async asset => { await mail(asset); await mail(asset, colleagueId) }],
      ['a mail that is deleted in the directory', false, async asset => directory(await mail(asset), sql`deleted_at=now()`)],
      ['a mail that is private to a colleague in the directory', false, async asset => directory(await mail(asset), sql`visibility_scope='private', owner_user_id=${colleagueId}::uuid`)],
    ]
    for (const [name, open, prepare] of cases) {
      const file = await store('fall.txt', 'text/plain', { text: 'INHALT' })
      await prepare(file.asset)
      expect((await say('Was steht da?', [file])).first.includes('INHALT'), name).toBe(open)
      const reader = await say('Lies', [], function* () { yield read('asset:' + file.asset); yield answer })
      expect(textIn(reader.requests[1]!.at(-1)!).includes('INHALT'), name).toBe(open)
    }
  })

  it('lose the name of an earlier one as soon as it is blocked, and the turn goes on', async () => {
    const gone = await store('verschwunden.pdf', 'application/pdf', { text: 'Inhalt' }), { at } = await say('Hier', [gone, await store('bleibt.txt', 'text/plain', { text: 'bleibt' })])
    // One message later the files would still be shown with their content.
    await say('Danke', [], undefined, at)
    const { result, requests } = await say('Lies die zweite', [], async function* () { await block(gone.asset); yield read('datei_2'); yield answer }, at)
    expect(result).toMatchObject({ status: 'completed' })
    expect(requests.map(request => request.some(message => textIn(message).includes('verschwunden')))).toEqual([true, false])
    expect(requests[1]!.map(textIn).join('\n')).toContain('`bleibt.txt` · text file · 1 kB · ')
    expect(requests[1]!.map(textIn).join('\n')).toContain('1 file withheld')
    // Blocked after the first request was written and before it left.
    const late = await store('knapp.pdf', 'application/pdf', { text: 'Inhalt' }), second = await say('Hier', [late])
    await say('Danke', [], undefined, second.at)
    world.whileStarting = () => block(late.asset)
    const next = await say('Und das Bild?', [await store('bild.png', 'image/png', { bytes: door })], undefined, second.at)
    expect(next.result).toMatchObject({ status: 'completed' })
    expect(JSON.stringify(next.requests)).not.toContain('knapp')
  })

  describe('a recording without a transcript', () => {
    const voice = Buffer.from('sound'), said = 'Der Schlüssel liegt unter der Matte.'
    const open = function* () { yield read('datei_1'); yield answer }
    const derivedFrom = async ({ asset }: Stored) => (await sql<{ id: string }>`SELECT asset_id AS id FROM asset_sources
      WHERE source_parent_type='asset' AND source_parent_id=${asset}::uuid`.execute(admin!)).rows.map(row => row.id)
    const secondRequest = ({ requests }: { requests: Message[][] }) => requests[1]!.map(textIn).join('\n')

    it('is transcribed when SARA opens it, once, and stays readable', async () => {
      const file = await store('neu.m4a', 'audio/x-m4a', { bytes: voice })
      const turn = await say('Wo liegt der Schlüssel?', [file], open)
      expect(turn.result, turn.first).toMatchObject({ status: 'completed' })
      expect(turn.first).toContain('· datei_1\nIt has no transcript yet. Open the file now, that transcribes it.')
      expect(secondRequest(turn)).toContain('> ' + said)
      expect(secondRequest(turn)).toContain('This recording was transcribed just now, by this read. Names and rare words can be misheard.')
      const later = await say('Und noch einmal?', [], open, turn.at)
      expect(secondRequest(later)).toContain('> ' + said)
      expect(secondRequest(later)).not.toContain('transcribed just now')
      expect(world.transcribe).toHaveBeenCalledOnce()
    })

    it('uses the transcript of the same recording under another upload', async () => {
      const checksum = randomBytes(32).toString('hex')
      const old = await store('alt.mp3', 'audio/mpeg', { bytes: voice, checksum, text: said, transcript: true }), mail = await mailWith([old])
      const file = await store('neu.mp3', 'audio/mpeg', { bytes: voice, checksum })
      const turn = await say('Wo liegt der Schlüssel?', [file], open)
      expect(turn.first).toContain('Whole transcript, 36 characters, nothing is left to open.\n> ' + said)
      expect(secondRequest(turn)).toContain('> ' + said)
      expect(await storedText(file)).toBe(said)
      expect(world.transcribe).not.toHaveBeenCalled()
      // What is shown came from the other upload, so a block of that one or of its mail counts as well.
      const fresh = await store('noch.mp3', 'audio/mpeg', { bytes: voice, checksum })
      await exec(sql`DELETE FROM asset_text WHERE asset_version_id=${file.version}::uuid`)
      expect((await say('Und hier?', [fresh], async function* () { await blockMail(mail); yield answer })).result).toMatchObject({ status: 'failed' })
      expect((await say('Und jetzt?', [fresh])).first).toContain('It has no transcript yet.')
    })

    it('never leaves when it is blocked or belongs to somebody else', async () => {
      const blocked = await say('Was ist zu hören?', [await store('gesperrt.mp3', 'audio/mpeg', { bytes: voice, blocked: true })])
      expect(blocked.first).toContain('1 attached file is withheld')
      const theirs = await say('Was ist zu hören?', [await store('kollege.mp3', 'audio/mpeg', { bytes: voice, owner: colleagueId })], open)
      expect(secondRequest(theirs)).toContain('Only its owner can have it transcribed.')
      const file = await store('spaeter.mp3', 'audio/mpeg', { bytes: voice })
      const later = await say('Was ist zu hören?', [file], async function* () {
        await block(file.asset)
        yield read('datei_1')
        yield answer
      })
      expect(later.result).toMatchObject({ status: 'failed' })
      const attached = await store('post.mp3', 'audio/mpeg', { bytes: voice }), mail = await mailWith([attached])
      await say('Was ist zu hören?', [attached], async function* () { await blockMail(mail); yield read('datei_1'); yield answer })
      expect(world.transcribe).not.toHaveBeenCalled()
    })

    it('stores nothing when it is blocked while the provider works', async () => {
      const file = await store('sperre.mp3', 'audio/mpeg', { bytes: voice })
      world.transcribe = vi.fn(async () => { await block(file.asset); return spoken(said) })
      const turn = await say('Was ist zu hören?', [file], open)
      expect(turn.result).toMatchObject({ status: 'failed' })
      expect(turn.requests).toHaveLength(1)
      await new Promise(resolve => setTimeout(resolve, 1500))
      expect(await storedText(file)).toBeUndefined()
      expect(await derivedFrom(file)).toEqual([])
    })

    // Linked as the import does it, or only by its attachment.
    it.each(['linked', 'attached'] as const)('leaves a transcript file that is as closed as the mail of the recording (%s)', async kind => {
      const file = await store(kind + '.mp3', 'audio/mpeg', { bytes: voice }), mail = await mailWith(kind === 'linked' ? [file] : [])
      if (kind === 'attached') await exec(sql`INSERT INTO email_attachment(tenant_id,user_id,email_message_id,source_provider,source_account_id,source_object_id,filename,mime_type,asset_id,asset_version_id)
        SELECT tenant_id,user_id,id,source_provider,source_account_id,${'attachment-' + mail},'attached.mp3','audio/mpeg',${file.asset}::uuid,${file.version}::uuid FROM email_message WHERE id=${mail}::uuid`)
      await createIntegrationAccount(admin!, { tenantId, userId: colleagueId })
      const turn = await say('Was ist zu hören?', [file], open)
      expect(secondRequest(turn)).toContain('> ' + said)
      const [derived] = await derivedFrom(file)
      expect(derived).toBeDefined()
      const seenBy = (user: string) => asUser(async () => {
        const access = await resolvePreparedObjectMailboxAccess(getDatabase(), { tenantId, userId: user })
        return { chat: (await readableAssets(getDatabase(), { tenantId, threadId: turn.at.threadId, userId: user }, [derived!])).length,
          app: await new AssetService(getDatabase()).getById(tenantId, derived!, { mailbox_access: access }).then(() => true, () => false) }
      }, user)
      expect(await seenBy(userId)).toEqual({ chat: 1, app: true })
      expect(await seenBy(colleagueId)).toEqual({ chat: 0, app: false })
      const openDerived = async () => secondRequest(await say('Lies die Abschrift', [], function* () { yield read('asset:' + derived); yield answer }))
      expect(await openDerived()).toContain(said)
      await blockMail(mail)
      expect(await openDerived()).not.toContain(said)
    })

    it('leaves a transcript file that is blocked with the recording', async () => {
      const file = await store('selbst.mp3', 'audio/mpeg', { bytes: voice })
      const { at } = await say('Was ist zu hören?', [file], open)
      const [derived] = await derivedFrom(file)
      const seen = () => asUser(() => readableAssets(getDatabase(), { tenantId, threadId: at.threadId, userId }, [derived!]))
      expect(await seen()).toHaveLength(1)
      await asUser(async () => new AssetService(getDatabase()).updateAsset({ tenant_id: tenantId, actor_id: userId, asset_id: file.asset, no_ai_usage: true,
        mailbox_access: await resolvePreparedObjectMailboxAccess(getDatabase(), { tenantId, userId }) }))
      expect(await seen()).toEqual([])
    })

    it('is not transcribed for a message that another agent wrote', async () => {
      const turn = await say('Lies die Aufnahme', [await store('agent.mp3', 'audio/mpeg', { bytes: voice })], open, undefined, 'agent')
      expect(secondRequest(turn)).toContain('The recording has no transcript. It is transcribed when the user asks for it in a chat.')
      expect(world.transcribe).not.toHaveBeenCalled()
    })

    it('says why the provider gave none', async () => {
      world.transcribe = vi.fn(async () => new Response('{"error":{"message":"bad audio"}}', { status: 400 }))
      const refused = await say('Was ist zu hören?', [await store('kaputt.mp3', 'audio/mpeg', { bytes: voice })], open)
      expect(refused.result).toMatchObject({ status: 'completed' })
      expect(secondRequest(refused)).toContain('The recording was not transcribed. The voice input provider did not return a transcript.')
      world.key = false
      const keyless = await say('Was ist zu hören?', [await store('ohne.mp3', 'audio/mpeg', { bytes: voice })], open)
      expect(secondRequest(keyless)).toContain('The workspace has no active key for the selected voice input provider.')
    })

    it('keeps what was paid for when the user stops', async () => {
      const file = await store('stopp.mp3', 'audio/mpeg', { bytes: voice })
      world.transcribe = vi.fn(async () => {
        await exec(sql`UPDATE chat_turn SET cancel_requested_at=clock_timestamp() WHERE status='running' AND tenant_id=${tenantId}::uuid`)
        return spoken(said)
      })
      const turn = await say('Was ist zu hören?', [file], open)
      expect(turn.result.status).not.toBe('completed')
      expect(turn.requests).toHaveLength(1)
      await vi.waitFor(async () => expect(await storedText(file)).toBe(said), 10_000)
      expect(world.transcribe).toHaveBeenCalledOnce()
    })

    it('goes on behind an answer that could not wait for it', async () => {
      const file = await store('lang.mp3', 'audio/mpeg', { bytes: voice })
      vi.stubEnv('AI_EMPLOYEE_CHAT_NO_PROGRESS_WARN_MS', '5000')
      vi.stubEnv('AI_EMPLOYEE_CHAT_NO_PROGRESS_ABORT_MS', '14000')
      let finish = () => {}
      world.transcribe = vi.fn(() => new Promise(resolve => { finish = () => resolve(spoken(said)) }))
      try {
        const turn = await say('Was ist zu hören?', [file], open)
        expect(turn.result).toMatchObject({ status: 'completed' })
        expect(secondRequest(turn)).toContain('The recording is being transcribed right now. That goes on, also after your answer.')
        finish()
        await vi.waitFor(async () => expect(await storedText(file)).toBe(said), 10_000)
        expect((await say('Und jetzt?', [], open, turn.at)).requests[1]!.map(textIn).join('\n')).toContain('> ' + said)
        expect(world.transcribe).toHaveBeenCalledOnce()
      } finally { vi.unstubAllEnvs() }
    })
  })

  it('change nothing in a chat that has none', async () => {
    const { first } = await say('Hallo')
    expect(first).not.toMatch(/## Files|datei_/)
    expect(first).toContain(NOTHING_READ)
  })
})
