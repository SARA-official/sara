import { readFile } from 'node:fs/promises'
import path from 'node:path'
import ts from 'typescript'
import { describe, expect, it, vi } from 'vitest'
import { GuestAccessService } from '../../services/GuestAccessService'
import { deliverToStream, gateGuestStream, streamDelivered } from './guestStreamGate'

/** The production send and finish functions of the stream route, writing into a recording reply. */
async function streamSenders() {
  const source = await readFile(path.resolve(process.cwd(), 'src/routes/chat/stream.ts'), 'utf8')
  const file = ts.createSourceFile('stream.ts', source, ts.ScriptTarget.Latest, true)
  const declarations = file.statements.filter((node) => ts.isFunctionDeclaration(node) &&
    ['sendSSEEvent', 'finishSSE'].includes(node.name?.text ?? '')).map((node) => node.getText(file))
  const compiled = ts.transpileModule(declarations.join('\n'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText
  return new Function('writeChatSseEvent', 'deliverToStream', `${compiled}; return { sendSSEEvent, finishSSE }`)(
    (reply: { written: string[] }, event: string) => reply.written.push(event), deliverToStream)
}

function recordingReply() {
  const written: string[] = []
  const raw = { writableEnded: false, destroyed: false, end: vi.fn(() => { raw.writableEnded = true }) }
  return { written, raw } as any
}

describe('a guest switched off while an answer is streaming', () => {
  it('gets nothing after the change and the stream ends; the user himself is never asked', async () => {
    const { sendSSEEvent, finishSSE } = await streamSenders()
    const row = { active: true, sessions_valid_from: new Date(0) }
    const read = vi.fn(async () => ({ ...row }))
    const db = { selectFrom: () => ({ select: () => ({ where: () => ({ executeTakeFirst: read }) }) }) } as any
    const signedIn = { method: 'otp', at: Math.floor(Date.now() / 1000) }

    const own = recordingReply()
    sendSSEEvent(own, 'reply_delta', {})
    finishSSE(own)
    expect(own.written).toEqual(['reply_delta', 'done'])
    expect(own.raw.writableEnded).toBe(true)
    expect(read).not.toHaveBeenCalled()

    const guest = recordingReply()
    gateGuestStream(guest, () => new GuestAccessService(db).sessionStillCounts('access', signedIn, db))
    sendSSEEvent(guest, 'reply_delta', {})
    await streamDelivered(guest)
    expect(guest.written).toEqual(['reply_delta'])

    row.active = false
    sendSSEEvent(guest, 'reply_delta', {})
    sendSSEEvent(guest, 'persisted_message', {})
    finishSSE(guest)
    await streamDelivered(guest)
    expect(guest.written).toEqual(['reply_delta'])
    expect(guest.raw.end).toHaveBeenCalledTimes(1)
    expect(read).toHaveBeenCalledTimes(2)
  })
})
