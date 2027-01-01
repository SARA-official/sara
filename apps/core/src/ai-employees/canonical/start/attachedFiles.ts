// Give the turn the files of its chat: signs, text and pictures for the first request, evidence for every later check.
// chatFileRights.ts decides what may be used, attachedFilesMarkdown.ts says it, round/pictures.ts shows the images.
import { workspaceRecordSourceTitle } from '@sara/contracts'
import type { ChatMessage } from '../../../ai-runtime/messages/chatTurnTypes'
import { getDatabase } from '../../../config/database'
import { readableAssets } from '../../../db/operations/chatFileRights'
import type { ChatFile } from '../../../db/operations/chatFiles'
import { readChatFileContents, unreadableFiles } from '../../../db/operations/chatFileText'
import type { ActiveChat, ChatBroker } from '../round/broker'
import { createChatPictures } from '../round/pictures'
import type { createCitationChoices } from '../session/knowledgeCitations'
import type { TurnEvidence } from '../sdk/sdkHost'
import { issueDocumentReference } from '../tools/executor/references'
import { attachedFilesMarkdown, fileBlock, type ShownFile } from './attachedFilesMarkdown'
import type { ChatStart } from './prepareChatStart'
import { shownAgain } from './shownAgain'

export async function attachFiles(start: ChatStart, { runId }: ActiveChat, { referenceStore }: ChatBroker, model: { seesImages: () => Promise<boolean> },
  citations: Pick<ReturnType<typeof createCitationChoices>, 'headings' | 'withdrawFiles'>) {
  const db = getDatabase(), { key } = start
  const pictures = createChatPictures(db, key, model.seesImages)
  const shown: ChatMessage[] = [], evidence: TurnEvidence[] = []
  if (!start.files && !start.readImages?.size) return { pictures, shown, evidence, recheckNames: async () => {} }
  const files = start.files ?? { current: [], earlier: [], withheld: { current: 0, earlier: 0 } }
  const { tenantId, actorId, agentId, threadId, turnId, sessionId, messageId } = key
  const scope = { tenantId, threadId, userId: actorId }
  const readable = start.availableTools.includes('workspace_read')
  // The sign selects a file version of this run. It grants nothing, every read checks the rights again.
  const signed = (file: ChatFile): ShownFile => ({ file, sign: readable && file.currentVersionId
    ? issueDocumentReference(referenceStore, { tenantId, actorId, runId }, 'asset:' + file.assetId, file.currentVersionId).ref : undefined })
  const sees = [...files.current, ...files.earlier].some(file => file.mime.startsWith('image/'))
  let restored = files.earlier.filter(file => start.restored?.has(file.versionId))
  // A read can show a picture never attached to a message. Reopen only
  // its exact version and only under the current reader's original gate.
  if (start.readImages?.size) {
    for (const file of await readableAssets(db, scope, [...start.readImages.values()])) {
      if (start.readImages.get(file.version) !== file.id || !file.mime.startsWith('image/')) continue
      restored.push({ assetId: file.id, versionId: file.version, mime: file.mime, name: file.original_filename,
        currentVersionId: file.current ? file.version : null, bytes: Number(file.size_bytes), refs: file.refs, sentAt: '' })
    }
    await start.historyFiles(new Set(restored.map(file => file.versionId)))
  }
  const dependencies = (file: ChatFile) => {
    const source = start.copies?.get(file.versionId)
    return source ? [source.asset] : []
  }
  const eligible = (allowed: ReadonlySet<string>, file: ChatFile) => {
    const source = start.copies?.get(file.versionId)
    return allowed.has(file.versionId) && (!source || allowed.has(source.copy))
  }
  const copyIds = restored.flatMap(dependencies)
  if (copyIds.length) {
    const open = new Set((await readableAssets(db, scope, copyIds)).map(item => item.version))
    const denied = restored.filter(file => {
      const source = start.copies?.get(file.versionId)
      return source && !open.has(source.copy)
    })
    if (denied.length) {
      citations.withdrawFiles(referenceStore, denied)
      restored = restored.filter(file => !denied.includes(file))
      await start.historyFiles(new Set(restored.map(file => file.versionId)), true)
    }
  }
  const other = files.earlier.filter(file => !start.restored?.has(file.versionId))
  await Promise.all(restored.filter(file => file.mime.startsWith('image/'))
    .map(file => pictures.open({ assetId: file.assetId, versionId: file.versionId, name: file.name })))
  const justBefore = other.filter(file => file.justBefore), asked = [...files.current, ...justBefore]
  const [contents, unreadable, images] = await Promise.all([readChatFileContents(db, scope, files.current, justBefore), unreadableFiles(db, tenantId, other),
    Promise.all(asked.map(({ assetId, versionId, name, mime }) => mime.startsWith('image/') ? pictures.open({ assetId, versionId, name }) : undefined))])
  const opened = new Map(asked.map((file, at) => {
    const image = images[at], item: ShownFile = { ...signed(file), content: contents.get(file.versionId),
      picture: typeof image === 'string' ? { unseen: image } : image && 'shown' }
    return [file.versionId, { image, item }]
  }))
  const item = (file: ChatFile) => opened.get(file.versionId)!.item
  const repeated = justBefore.filter(file => shownAgain(item(file), start.exchange?.answer?.text ?? '')), visible = [...files.current, ...repeated]
  const current = files.current.map(item), before = repeated.map(item)
  const listed = other.filter(file => !repeated.includes(file))
  let earlier: ShownFile[] = listed.map(file => ({ ...signed(file), content: unreadable.has(file.versionId) ? { reason: unreadable.get(file.versionId)! } : undefined }))
  for (const file of visible) {
    const { image, item } = opened.get(file.versionId)!
    if (typeof image === 'object') shown.push(image)
    if (item.picture !== 'shown' && !(item.content && 'text' in item.content)) continue
    // Shown content can be cited like the result of a read.
    const ref = 'asset:' + file.assetId, title = workspaceRecordSourceTitle({ ref, original_filename: file.name }), sources = referenceStore.currentTurnWorkspaceSources
    sources.push({ title, kind: 'asset', entity_type: 'asset', entity_id: ref, evidence_ids: [ref], tool: 'workspace_read', purpose: 'result' })
    item.number = citations.headings(sources)(title, ref).trim()
  }
  const options = { sees: sees && await pictures.sees() }
  // Only immutable file versions may contribute the saved text to a later request. A file of the message before that is
  // shown again stays with this turn, so the next request continues this one and holds it once.
  const kept = [...current, ...before]
  const text = attachedFilesMarkdown({ current, before, earlier: [], withheld: { current: files.withheld.current, earlier: 0 } }, options)
  let offset = 0
  const spans = kept.map((item): [number, number] => {
    const block = fileBlock(item), first = text.indexOf(block, offset)
    offset = first + block.length
    return [first, offset]
  })
  const original = text ? { text, spans, versions: kept.map(item => item.file.versionId) } : undefined
  const copied = kept.flatMap(({ file, content }): [string, string, string][] => {
    if (!content || !('text' in content) || !content.copyVersion) return []
    const asset = content.copyOf?.find(ref => ref.startsWith('asset:'))
    return asset ? [[file.versionId, asset.slice(6), content.copyVersion]] : []
  })
  const describe = () => start.describeFiles(attachedFilesMarkdown({ current, before, earlier,
    withheld: { ...files.withheld, earlier: files.withheld.earlier + listed.length - earlier.length } }, options), [...current, ...before].some(item => item.number), original, copied)
  describe()
  // The content went to the model, so it is evidence like anything it reads itself: checked before every request and
  // before the answer, and stored with the answer.
  const copies = visible.flatMap(({ versionId }) => { const content = contents.get(versionId); return content && 'text' in content && content.copyOf || [] })
  if (visible.length || restored.length) evidence.push({ grant: 'attached_file', input: { tenantId, userId: actorId, agentId, toolName: 'workspace_read', payload: {}, referenceStore,
    runtime: { sessionId, runId, chatThreadId: threadId, chatTurnId: turnId, sourceMessageId: messageId } },
    evidence: () => ({ sourceRefs: [...new Set([...visible.flatMap(file => file.refs), ...copies,
      ...restored.flatMap(file => [...file.refs, ...dependencies(file).map(id => 'asset:' + id)])])], wikiReads: [], noteBodies: [], dealReceipts: [] }) })
  /** Drop a revoked name, image and stored text together before the next request leaves. */
  async function recheckNames() {
    if (!earlier.length && !restored.length) return
    const allowed = new Set((await readableAssets(db, scope, [...restored.map(file => file.assetId), ...restored.flatMap(dependencies), ...earlier.map(({ file }) => file.assetId)])).map(row => row.version))
    citations.withdrawFiles(referenceStore, [...restored, ...earlier.map(item => item.file)].filter(file => !eligible(allowed, file)))
    if (restored.some(file => !eligible(allowed, file))) {
      restored = restored.filter(file => eligible(allowed, file))
      await start.historyFiles(new Set(restored.map(file => file.versionId)), true)
    }
    if (earlier.every(({ file }) => allowed.has(file.versionId))) return
    earlier = earlier.filter(({ file }) => allowed.has(file.versionId))
    describe()
  }
  return { pictures, shown, evidence, recheckNames }
}
export type AttachedFiles = Awaited<ReturnType<typeof attachFiles>>
