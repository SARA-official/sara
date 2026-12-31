/** Source-shape guard for the one-box 2E waiting-to-answer transition. */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

const HERE = join(__dirname, '..')
const paneCss = readFileSync(join(HERE, 'ConversationPane.module.css'), 'utf8')
const leadInCss = readFileSync(join(HERE, 'ChatLeadIn.module.css'), 'utf8')
const leadInSource = readFileSync(join(HERE, 'ChatLeadIn.tsx'), 'utf8')
const paneSource = readFileSync(join(HERE, 'ConversationPane.tsx'), 'utf8')
const draftSource = readFileSync(join(HERE, 'StreamingDraft.tsx'), 'utf8')
const messageCss = readFileSync(join(HERE, 'MessageTurn.module.css'), 'utf8')
const screenSource = readFileSync(join(HERE, '..', '..', 'ChatScreen.tsx'), 'utf8')

describe('the 2E cascade owns one waiting-to-answer geometry', () => {
  it('keeps portrait, waiting state and streamed draft in one component', () => {
    expect(leadInSource).toContain('src={SARA_PORTRAIT_SRC ?? undefined}')
    expect(leadInSource).toContain('<StreamingDraft')
    expect(paneSource).toContain('content={activeAssistantContent}')
    expect(paneSource).not.toContain('import { StreamingDraft }')
    expect(paneSource).not.toContain('draftAvatar')
    expect(paneCss).not.toContain('.draftTurn')
    expect(screenSource).not.toContain('new Image()')
    expect(screenSource).not.toContain('portrait.decode')
  })

  it('stages every entrance and releases the answer without moving rows', () => {
    expect(leadInCss).toContain('chat-cascade-materialize 750ms')
    expect(leadInCss).toContain('hsl(var(--sara-color-border-strong))')
    expect(leadInCss).toContain('900ms both')
    expect(leadInCss).toContain('chat-cascade-gather 1400ms')
    expect(leadInCss).toContain('1900ms both')
    expect(leadInCss).toContain('animation-delay: 2400ms')
    expect(leadInCss).toContain('chat-cascade-sweep 32000ms')
    expect(leadInCss).toContain('2650ms both')
    expect(leadInCss).toContain('chat-cascade-merge-gap 1600ms')
    expect(leadInSource).toContain('const ANSWER_RELEASE_WORD_DELAY_MS = 980')
    expect(leadInSource).toContain('hairlineExitMs + wordDelayMs')
    expect(draftSource).toContain('ordinal * STREAMING_WORD_STAGGER_MS')
    expect(draftSource).toContain('revealStartedAtMs')
    expect(leadInCss).toContain('grid-area: 1 / 1')
    expect(leadInSource).toContain('content={content ?? displayContent}')
    expect(leadInCss).toContain('grid-template-columns: minmax(0, 1fr)')
    expect(leadInCss).toMatch(/\.stage\s*\{[^}]*min-width:\s*0;/su)
    expect(leadInCss).toMatch(
      /\.root\[data-release-phase='hairlineOut'\] \.hairline\s*\{[^}]*chat-cascade-hairline-out 900ms/su
    )
    expect(leadInCss).toMatch(
      /\.root\[data-writing='true'\] \.pulse\s*\{[^}]*animation:\s*none;[^}]*opacity:\s*0;/su
    )
    expect(leadInSource).toContain("releasePhase === 'waiting' || releasePhase === 'hairlineOut'")
    expect(leadInCss).toContain('chat-cascade-merge-line 1600ms')
    expect(leadInCss).not.toContain('chat-cascade-activity-out')
    expect(leadInSource).toContain('onRevealDeadlineChange={handleRevealDeadlineChange}')
    expect(draftSource).toContain('deadlineMs: mountedAtMs + delayMs + STREAMING_WORD_ENTRY_MS')
    expect(paneSource).toContain('onHandover={handleCascadeHandover}')
  })

  it('uses the dots/status row as the only visible debug trigger', () => {
    expect(leadInSource).toContain('aria-expanded={hasDebug ? isDebugOpen : undefined}')
    expect(leadInSource).toContain('onClick={() => setIsDebugOpen((current) => !current)}')
    expect(leadInSource).toContain('hideSummary')
  })

  it('scopes every stream control projection to the conversation on screen', () => {
    expect(screenSource).toContain(
      'const sessionOwnsVisibleThread = streamState.ownsTurn && streamState.threadId === threadId'
    )
    expect(screenSource).toContain(
      'const isTurnInFlight = sessionHasInFlightTurn || sessionHandoverPending'
    )
    expect(screenSource).toContain(
      'persistedReplyId && !messages.some((message) => message.id === persistedReplyId)'
    )
    expect(screenSource).toContain('persistedMessage: streamState.persistedMessage')
    expect(screenSource).toContain('streamThreadId: streamState.threadId')
    expect(screenSource).toContain('streamPhase: streamState.phase')
    expect(screenSource).toContain('if (sessionOwnsVisibleThread) session.cancel()')
  })

  it('removes motion for both system and user reduced-motion preferences', () => {
    expect(leadInCss).toContain('@media (prefers-reduced-motion: reduce)')
    expect(leadInCss).toContain(":global([data-reduced-motion='always'])")
    expect(leadInSource).toContain('const REDUCED_RELEASE_MS = 200')
    expect(leadInCss).toContain('chat-cascade-reduced-answer-in 200ms')
    expect(messageCss).toContain(".root[data-cascade-reveal='true'] .column")
    expect(messageCss).not.toContain(".root[data-cascade-reveal='true'] {")
  })
})
