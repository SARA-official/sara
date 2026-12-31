// What is in the files of the current message and the one before: the stored text, or the reason why there is none. chatFileRights.ts
// was asked before. attachedFilesMarkdown.ts says it in words.
import { isAudioUploadMime } from '@sara/contracts'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { resolveAssetAccess } from '../../ai-employees/canonical/tools/executor/sourceDetailTools'
import { resolveAssetTextExtractionSupport } from '../../services/assetTextExtraction'
import { FINAL, unreadableReason, type UnreadableReason } from '../../services/unreadableFile'
import { readableAssets, type ChatFileScope } from './chatFileRights'
import type { ChatFile } from './chatFiles'

export type ChatFileText = { beginning: string; chars: number; complete: boolean }
export type NoTextReason = UnreadableReason | 'no_transcript' | 'in_progress' | 'unsupported' | 'failed' | 'empty' | 'not_extracted'
/** `copyOf`: the file whose stored transcript this is, when it is not the attached one, with the mails it came from. */
export type ChatFileContent = { text: ChatFileText; copyOf?: string[]; copyVersion?: string } | { reason: NoTextReason }

/** What the files of a request may take together, as before the rebuild. The rest is counted and stays readable. */
const TEXT_CHARS = 24_000

type Stored = { version: string; coverage: string | null; beginning: string; chars: number; copyOf?: string[]; copyVersion?: string }
const storedTexts = async (db: Kysely<Database>, versions: string[]): Promise<Stored[]> => versions.length ? await db.selectFrom('asset_text')
  .where('asset_version_id', 'in', versions).where(sql<boolean>`text_plain ~ '\\S'`)
  .select(['asset_version_id as version', 'coverage_status as coverage', sql<string>`substring(text_plain from 1 for ${TEXT_CHARS}::int)`.as('beginning'),
    sql<number>`char_length(text_plain)::int`.as('chars')]).execute() : []

/** The same recording can have been transcribed under another upload. That one has to pass the same gate. */
async function transcriptOfCopy(db: Kysely<Database>, scope: ChatFileScope, assetId: string) {
  const { tenantId, userId, threadId } = scope
  const { AssetService } = await import('../../services/AssetService')
  const { source } = await new AssetService(db).findAudioPresentationTranscript({ tenantId, userId, assetId,
    mailbox_access: await resolveAssetAccess({ db, input: { tenantId, userId, runtime: { chatThreadId: threadId } } }) })
  const copy = source && (await readableAssets(db, scope, [source.asset_id])).find(row => row.version === source.asset_version_id)
  if (!copy) return
  const text = (await storedTexts(db, [copy.version]))[0]
  return text && { ...text, copyOf: copy.refs, copyVersion: copy.version }
}

/** By version. The files of the current message come first. Short texts come whole. What they leave free goes to the
 * longer ones, and then to the files of the message before. */
export async function readChatFileContents(db: Kysely<Database>, scope: ChatFileScope, current: readonly ChatFile[], before: readonly ChatFile[] = []): Promise<ReadonlyMap<string, ChatFileContent>> {
  const files = [...current, ...before]
  const texts = new Map((await storedTexts(db, files.map(file => file.versionId))).map(row => [row.version, row]))
  for (const file of files) if (!texts.has(file.versionId) && isAudioUploadMime(file.mime)) {
    const transcript = await transcriptOfCopy(db, scope, file.assetId)
    if (transcript) texts.set(file.versionId, transcript)
  }
  const contents = new Map<string, ChatFileContent>()
  let left = TEXT_CHARS
  for (const group of [current, before]) {
    const sized = group.flatMap(({ versionId }) => texts.has(versionId) ? [{ versionId, ...texts.get(versionId)! }] : []).sort((a, b) => a.chars - b.chars)
    for (const [at, { versionId, beginning, chars, coverage, copyOf, copyVersion }] of sized.entries()) {
      // PostgreSQL counts characters, not UTF-16 units. So does this.
      const given = [...beginning].slice(0, Math.floor(left / (sized.length - at)))
      left -= given.length
      contents.set(versionId, { text: { beginning: given.join(''), chars, complete: coverage === 'complete' || coverage === 'complete_for_request' }, copyOf, copyVersion })
    }
  }
  const missing = files.filter(file => !contents.has(file.versionId))
  for (const [version, reason] of await noTextReasons(db, scope.tenantId, missing)) contents.set(version, { reason })
  return contents
}

/** Of these files the ones that no attempt can read, with the reason. */
export async function unreadableFiles(db: Kysely<Database>, tenantId: string, files: readonly ChatFile[]): Promise<ReadonlyMap<string, NoTextReason>> {
  if (!files.length) return new Map()
  const read = new Set((await db.selectFrom('asset_text').select('asset_version_id').where('asset_version_id', 'in', files.map(file => file.versionId))
    .where(sql<boolean>`text_plain ~ '\\S'`).execute()).map(row => row.asset_version_id))
  return new Map((await noTextReasons(db, tenantId, files.filter(file => !read.has(file.versionId)))).filter(([, reason]) => FINAL.has(reason)))
}

async function noTextReasons(db: Kysely<Database>, tenantId: string, files: readonly ChatFile[]): Promise<[string, NoTextReason][]> {
  const versions = files.filter(file => !isAudioUploadMime(file.mime)).map(file => file.versionId)
  if (!versions.length) return files.map(file => [file.versionId, 'no_transcript'])
  const jobs = await db.selectFrom('asset_processing_jobs').select(['asset_version_id as version', 'status']).where('tenant_id', '=', tenantId)
    .where('asset_version_id', 'in', versions).where('job_type', 'in', ['text_extract', 'ocr']).execute()
  const attempts = await db.selectFrom('asset_text_extraction_attempt').select(['asset_version_id as version', 'quality_state', 'errors_json'])
    .where('tenant_id', '=', tenantId).where('asset_version_id', 'in', versions).orderBy('created_at', 'desc').execute()
  return files.map(file => {
    const states = jobs.filter(job => job.version === file.versionId).map(job => job.status)
    return [file.versionId, noTextReason(file, states, attempts.find(attempt => attempt.version === file.versionId))]
  })
}

function noTextReason(file: ChatFile, jobs: readonly string[], attempt?: { quality_state: string; errors_json: unknown }): NoTextReason {
  if (isAudioUploadMime(file.mime)) return 'no_transcript'
  // What is wrong with the file itself stays, also while another job waits for it.
  const known = unreadableReason(attempt?.errors_json)
  if (known) return known
  if (jobs.some(status => status === 'pending' || status === 'running')) return 'in_progress'
  if (!resolveAssetTextExtractionSupport({ mime: file.mime, filename: file.name }).supported) return 'unsupported'
  if (attempt?.quality_state === 'failed' || jobs.some(status => status === 'failed' || status === 'dead_letter')) return 'failed'
  return attempt ? 'empty' : 'not_extracted'
}
