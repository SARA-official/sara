// A recording without a transcript is transcribed when SARA opens it in a chat. LongAudioTranscriptionService owns the
// rights, the provider, the pieces and what is stored. This file only decides how long the read waits for it.
import { sql, type Kysely } from 'kysely'
import { getAiEmployeeChatRuntimeLimits } from '../../config/chatRuntimeLimits'
import type { Database } from '../../config/database'
import { withIndependentDatabaseConnectionScope } from '../../config/database-connection-scope'
import { readableAssets } from '../../db/operations/chatFileRights'
import { AssetService } from '../AssetService'
import { mailAttachmentAssetAccessPredicate, resolvePreparedObjectMailboxAccess } from '../prepared-metadata/PreparedObjectReadService'
import { readsFilledPages } from '../read-adapters/knowledgeFirstPage'
import { transcribeAudioAsset } from './LongAudioTranscriptionService'
import { VoiceInputError } from './VoiceInputTranscriptionService'

/** `note`: what the reader of the text has to know about it. */
type Outcome = { available: boolean; reason?: string; note?: string }
type Recording = { tenantId: string; userId: string; assetId: string; assetVersionId: string; turnId: string; threadId: string }
type Work = { outcome: Promise<Outcome>; movedAt: number; turns: Set<string> }

// What a read started goes on without it. A second read of the same recording joins it instead of paying again.
const running = new Map<string, Work>()
/** A direct read may wait until nothing has moved for half the time a chat may stand still, a read of a program 15 s.
 * The answer has to be there a little before. */
const patienceMs = () => (readsFilledPages() ? getAiEmployeeChatRuntimeLimits().noProgressAbortMs / 2 : 15_000) - 5_000

const STILL_RUNNING = 'The recording is being transcribed right now. That goes on, also after your answer. ' +
  'Tell the user that it is not finished and that they can ask again in a few minutes. What is already transcribed is kept.'

// The account behind the service does not serve us: no billing, no quota, a refused key. The user needs to know only this.
const UNAVAILABLE = 'The service that transcribes recordings is not available at the moment. The recording itself is stored. Tell the user so in plain words.'

const JUST_TRANSCRIBED = 'This recording was transcribed just now, by this read. Names and rare words can be misheard. Say so when the answer rests on one.'

function start(db: Kysely<Database>, recording: Recording, key: string): Work {
  const work: Work = { movedAt: Date.now(), outcome: Promise.resolve({ available: false }), turns: new Set() }
  running.set(key, work)
  work.outcome = withIndependentDatabaseConnectionScope(() => transcribe(db, recording, work))
    .finally(() => running.delete(key))
  return work
}

/** Did a person write the message of this turn? A wake-up or another agent does not spend money on a transcript. */
async function userAsked(db: Kysely<Database>, { tenantId, turnId }: Recording) {
  const { rows } = await sql`SELECT FROM public.chat_turn turn JOIN public.chat_messages message ON message.id = turn.user_message_id
    WHERE turn.id = ${turnId}::uuid AND turn.tenant_id = ${tenantId}::uuid AND message.role = 'user'
      AND message.message_params #>> '{sender,class}' IS DISTINCT FROM 'agent'`.execute(db)
  return rows.length > 0
}

export async function transcribeOnOpen(db: Kysely<Database>, recording: Recording, signal?: AbortSignal): Promise<Outcome> {
  if (!await userAsked(db, recording)) return { available: false, reason: 'The recording has no transcript. It is transcribed when the user asks for it in a chat.' }
  const key = [recording.tenantId, recording.userId, recording.assetVersionId].join(':'), joined = running.get(key)
  const work = joined ?? start(db, recording, key), joinedAt = Date.now()
  work.turns.add(recording.turnId)
  let timer: ReturnType<typeof setTimeout> | undefined, stop = () => {}
  const waited = new Promise<Outcome>((resolve, reject) => {
    const wait = () => {
      // Only the read that started the work sees it move. One that joined has no statements of its own meanwhile.
      const left = (joined ? joinedAt : work.movedAt) + patienceMs() - Date.now()
      if (left > 0) timer = setTimeout(wait, left)
      else resolve({ available: false, reason: STILL_RUNNING })
    }
    wait()
    stop = () => reject(signal!.reason)
    signal?.addEventListener('abort', stop, { once: true })
  })
  try { return await Promise.race([work.outcome, waited]) }
  finally { clearTimeout(timer); signal?.removeEventListener('abort', stop) }
}

async function transcribe(db: Kysely<Database>, { tenantId, userId, assetId, threadId }: Recording, work: Work): Promise<Outcome> {
  const stop = new AbortController()
  // Transcribing is processing SARA starts itself: a recording from the mail of a mailbox without a connection is not sent out.
  const processable = async (id: string) => (await sql`SELECT FROM public.assets a WHERE a.id = ${id}::uuid AND ${mailAttachmentAssetAccessPredicate(
    { tenantId: 'a.tenant_id', assetId: 'a.id' }, await resolvePreparedObjectMailboxAccess(db, { use: 'processing', tenantId, userId }))}`.execute(db)).rows.length > 0
  const open = async (id: string) => (await readableAssets(db, { tenantId, threadId, userId }, [id])).length > 0 && await processable(id)
  // The user stopped every turn that waits for it, or the recording or its mail was blocked: no further piece leaves or is paid for. What
  // came back before is stored. This is also the database statement by which the waiting read sees that the work goes on.
  const checkStop = async () => {
    work.movedAt = Date.now()
    const { rows } = await sql`SELECT FROM public.chat_turn WHERE id = ANY(${[...work.turns]}::uuid[]) AND tenant_id = ${tenantId}::uuid AND cancel_requested_at IS NULL`.execute(db)
    if (!rows.length || !await open(assetId)) stop.abort()
  }
  const watch = () => { void checkStop().catch(() => undefined) }
  try {
    if (!await open(assetId)) return { available: false, reason: 'This recording may not be used.' }
    const assets = new AssetService(db)
    // The same recording can have been transcribed under another upload.
    const { source } = await assets.findAudioPresentationTranscript({ tenantId, userId, assetId,
      mailbox_access: await resolvePreparedObjectMailboxAccess(db, { use: 'reading', tenantId, userId }) })
    if (source && source.asset_id !== assetId && await open(source.asset_id) &&
        await assets.copyAudioPresentationTranscript({ tenantId, userId, sourceAssetId: source.asset_id, targetAssetId: assetId }).catch(() => false)) return { available: true }
    const { status } = await transcribeAudioAsset({ tenantId, userId, assetId, compare: false, signal: stop.signal, beforePaidCall: checkStop,
      onProgress: watch, onPreparation: event => { if (event.step !== 'download') watch() } })
    return { available: true, ...(status === 'partial' ? { reason: 'No part of the recording could be transcribed.' } : { note: JUST_TRANSCRIBED }) }
  } catch (error) {
    if (!(error instanceof VoiceInputError)) {
      console.warn('[transcribe on open] failed', { tenantId, error: error instanceof Error ? error.name : 'unknown' })
      return { available: false, reason: 'The recording could not be transcribed.' }
    }
    // The pieces that came back before a refusal are stored and can be read.
    const partial = error.details?.partial_transcript as { persisted?: boolean; completed_segments?: number } | undefined
    return { available: partial?.persisted === true && Boolean(partial.completed_segments), reason: 'The recording was not transcribed. ' +
      (error.code === 'ASSET_NOT_FOUND' ? 'Only its owner can have it transcribed.' : error.code === 'VOICE_PROVIDER_KEY_ISSUE' ? UNAVAILABLE : error.message) }
  }
}
