// Show the model's thinking while it works and hand the same text to the stored reply. Only thinking
// takes this path: the answer stays withheld until it is verified and stored. A thought is never an
// answer, a source or a receipt.
import { sanitizeAssistantPresentationText } from '../../../coreengine/presenter/sanitizeAssistantOutput'
import { OWNER_FEEDBACK_SILENT_OUTPUT } from '../../../services/chat/ChatOwnerFeedbackSource'
import { redactSensitiveText } from '../../../services/logging/SensitiveLogRedaction'
import { emitChatReasoningDelta, flushChatReplyStreamBuffers, type ChatReplyStreamScope } from '../runtime/loopLifecycle'

const PUBLISH_MS = 500

type Scope = Omit<ChatReplyStreamScope, 'streamId' | 'offset' | 'legacyReplyStreamIds'>

// The shared redaction knows tokens and keys. Thinking can also repeat a password from a mail in
// plain words, which no answer check has seen yet.
const spokenSecret = /((?:pass(?:wor[dt]|phrase|wd)|kennwort|zugangscode|\bpin\b)[^\s:=]{0,12}(?:\s*[:=]+\s*|\s+(?:is|ist|lautet|war|was)\s*:?\s+))["'`„“*]*[^\s"'`“”*]+/giu

/** Whole lines only. A credential or an internal reference can be split across provider fragments. */
export function presentThinkingLine(line: string): string {
  return sanitizeAssistantPresentationText(redactSensitiveText(line.replaceAll(OWNER_FEEDBACK_SILENT_OUTPUT, '')).replace(spokenSecret, '$1[REDACTED]')).responseText
}

export function createThinkingStream(scope: Scope, options: {
  /** The user's switch, read once per turn. A switch that cannot be read shows nothing. */
  enabled: Promise<boolean>
  signal: AbortSignal
  assertActive: () => Promise<void>
}) {
  const streamId = `${scope.runId}:reasoning`
  const legacy = Promise.resolve(new Set<string>())
  let line = '', ready = '', kept = '', roundHasText = false, offset = 0, stopped = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let chain: Promise<void> = Promise.resolve()

  function stop() {
    stopped = true
    clearTimeout(timer)
    timer = undefined
    ready = ''
  }
  // The live stream can end early, for example on a failed status row. The text for the reply does not.
  function add(text: string) {
    kept += text
    if (!stopped) ready += text
  }
  async function publish() {
    timer = undefined
    if (stopped || !ready) return
    if (options.signal.aborted || !await options.enabled.catch(() => false)) return stop()
    // The lease can end while the model still writes. A lost run may not add another line.
    await options.assertActive()
    const content = ready
    ready = ''
    if (stopped || !content) return
    await emitChatReasoningDelta({ ...scope, streamId, offset, content, legacyReplyStreamIds: () => legacy })
    offset += Array.from(content).length
  }
  function schedule() {
    chain = chain.then(publish).catch(error => {
      stop()
      console.warn('[sdk-chat] Thinking stream ended', { runId: scope.runId,
        error: error instanceof Error ? error.name : 'unknown' })
    })
    return chain
  }
  return {
    /** Never waits: a slow status row may not slow down the provider stream. */
    consume(text: string) {
      if (!text) return
      if (options.signal.aborted) return stop()
      roundHasText = true
      const lines = (line + text).split('\n')
      line = lines.pop()!
      for (const done of lines) add(presentThinkingLine(done) + '\n')
      if (ready && !timer) timer = setTimeout(() => { void schedule() }, offset ? PUBLISH_MS : 0)
    },
    /** One model round is over. Its unfinished line is complete now. */
    async endRound() {
      if (line) add(presentThinkingLine(line) + '\n')
      line = ''
      if (roundHasText) add('\n')
      roundHasText = false
      if (stopped) return
      clearTimeout(timer)
      await schedule()
      await flushChatReplyStreamBuffers({ tenantId: scope.tenantId, runId: scope.runId, turnId: scope.turnId })
        .catch(() => stop())
    },
    stop,
    /** Everything shown in this run, for the stored reply. Null when the user's switch hides thinking. */
    async text() {
      // PostgreSQL text cannot hold a NUL. It must never cost the answer that is stored with this text.
      const text = await options.enabled.catch(() => false) ? kept.replaceAll('\u0000', '').trim() : ''
      return text || null
    },
  }
}
