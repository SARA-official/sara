'use client'

/**
 * The in-flight assistant draft, written word by word.
 *
 * Only words that arrived since the last render animate, and a draft longer than the cap stops
 * animating entirely so a long reply does not turn into a light show. Every word keeps its global
 * ordinal for the whole answer. The cascade shares one 600ms animation budget from first content arrival;
 * later chunks advance into that same timeline instead of extending the wait. Whitespace remains
 * literal, so the streamed text keeps its exact wrapping and line breaks.
 *
 * Under `prefers-reduced-motion` the per-character animation is switched off in CSS and the text
 * simply appends — still perceptible as arriving text, without the motion.
 */

import { useCallback, useEffect, useRef, useState } from 'react'

import { MarkdownBody } from './MarkdownBody'
import styles from './StreamingDraft.module.css'

interface StreamingInlineStyle {
  strong: boolean
  emphasis: boolean
  code: boolean
}

interface StreamingWordRun extends StreamingInlineStyle {
  text: string
}

type StreamingToken =
  | { kind: 'space'; text: string }
  | { kind: 'word'; text: string; runs: StreamingWordRun[] }

function streamingTokens(content: string): StreamingToken[] {
  const inlineContent = content
    .replace(/!\[([^\]]*)\]\([^)]*\)/gu, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/gu, '$1')
    .replace(/^\s{0,3}#{1,6}\s+/gmu, '')
    .replace(/^\s*>\s?/gmu, '')
    .replace(/^\s*(?:[-+*]\s+|\d+\.\s+)/gmu, '')
    .replace(/^\s*```[^\n]*$/gmu, '')
  const characters: Array<StreamingInlineStyle & { text: string }> = []
  let strong = false
  let emphasis = false
  let code = false
  let strongCloseAt = -1
  let emphasisCloseAt = -1
  let codeCloseAt = -1

  const canOpenAt = (index: number, markerLength: number) => {
    const before = inlineContent[index - 1] ?? ''
    const after = inlineContent[index + markerLength] ?? ''
    return !/\s/u.test(after) && !/[\p{L}\p{N}]/u.test(before)
  }

  const findClosingMarker = (marker: string, fromIndex: number) => {
    let candidate = inlineContent.indexOf(marker, fromIndex)
    while (candidate >= 0) {
      const before = inlineContent[candidate - 1] ?? ''
      const after = inlineContent[candidate + marker.length] ?? ''
      if (!/\s/u.test(before) && !/[\p{L}\p{N}]/u.test(after)) return candidate
      candidate = inlineContent.indexOf(marker, candidate + marker.length)
    }
    return -1
  }

  for (let index = 0; index < inlineContent.length; index += 1) {
    const char = inlineContent[index]
    const pair = inlineContent.slice(index, index + 2)

    if (code && index === codeCloseAt) {
      code = false
      codeCloseAt = -1
      continue
    }
    if (code) {
      characters.push({ text: char, strong, emphasis, code })
      continue
    }
    if (strong && index === strongCloseAt) {
      strong = false
      strongCloseAt = -1
      index += 1
      continue
    }
    if (emphasis && index === emphasisCloseAt) {
      emphasis = false
      emphasisCloseAt = -1
      continue
    }

    if (char === '`') {
      const closeAt = findClosingMarker('`', index + 1)
      if (closeAt >= 0) {
        code = true
        codeCloseAt = closeAt
        continue
      }
    }
    if ((pair === '**' || pair === '__') && canOpenAt(index, 2)) {
      const closeAt = findClosingMarker(pair, index + 2)
      if (closeAt >= 0) {
        strong = true
        strongCloseAt = closeAt
        index += 1
        continue
      }
    }
    if ((char === '*' || char === '_') && canOpenAt(index, 1)) {
      const closeAt = findClosingMarker(char, index + 1)
      if (closeAt >= 0) {
        emphasis = true
        emphasisCloseAt = closeAt
        continue
      }
    }
    characters.push({ text: char, strong, emphasis, code })
  }

  const tokens: StreamingToken[] = []
  let cursor = 0
  while (cursor < characters.length) {
    const isSpace = /\s/u.test(characters[cursor].text)
    let end = cursor + 1
    while (end < characters.length && /\s/u.test(characters[end].text) === isSpace) end += 1
    const group = characters.slice(cursor, end)

    if (isSpace) {
      tokens.push({ kind: 'space', text: group.map((entry) => entry.text).join('') })
    } else {
      const runs: StreamingWordRun[] = []
      for (const entry of group) {
        const previous = runs.at(-1)
        if (
          previous &&
          previous.strong === entry.strong &&
          previous.emphasis === entry.emphasis &&
          previous.code === entry.code
        ) {
          previous.text += entry.text
        } else {
          runs.push({ ...entry })
        }
      }
      tokens.push({ kind: 'word', text: group.map((entry) => entry.text).join(''), runs })
    }
    cursor = end
  }

  return tokens
}

/** Above this length the draft uses the canonical prose renderer without word animation. */
export const STREAMING_CHARACTER_ANIMATION_LIMIT = 480
/** Maximum stagger; compressed as needed to fit the shared answer budget. */
export const STREAMING_WORD_STAGGER_MS = 70
/** Mirrors `chat-word-in` in the CSS module so the owning handover can wait for the last word. */
export const STREAMING_WORD_ENTRY_MS = 200
/** Leaves 100ms of the 700ms arrival-to-paint target for rendering and paint. */
export const STREAMING_REVEAL_BUDGET_MS = 600

function streamingWordStaggerMs(wordCount: number): number {
  if (wordCount <= 1) return 0
  return Math.min(
    STREAMING_WORD_STAGGER_MS,
    (STREAMING_REVEAL_BUDGET_MS - STREAMING_WORD_ENTRY_MS) / (wordCount - 1)
  )
}

export function streamingDraftRevealDurationMs(
  content: string,
  initialWordDelayMs: number
): number {
  if (content.length > STREAMING_CHARACTER_ANIMATION_LIMIT) return initialWordDelayMs
  const wordCount = content.trim().split(/\s+/u).filter(Boolean).length
  if (wordCount === 0) return initialWordDelayMs
  return (
    initialWordDelayMs + (wordCount - 1) * streamingWordStaggerMs(wordCount) + STREAMING_WORD_ENTRY_MS
  )
}

export interface StreamingDraftProps {
  /** In-flight text for the turn this tab owns. */
  content: string
  /** Accessible name for the region holding the draft. */
  label: string
  /** Wall-clock instant at which the first word may appear. Stable for the whole answer. */
  revealStartedAtMs?: number
  /** A background tab already passed the release deadline; show the current projection as stable. */
  skipAnimation?: boolean
  /** Structured Markdown uses the same renderer as the persisted message, without flattening. */
  renderMarkdown?: boolean
  /** Reports when every word in this exact content projection will actually have finished. */
  onRevealDeadlineChange?: (content: string, deadlineMs: number) => void
}

interface StreamingWordProps {
  ordinal: number
  runs: StreamingWordRun[]
  scheduledAtMs: number
  onScheduled: (ordinal: number, deadlineMs: number) => void
}

function StreamingWord({ ordinal, runs, scheduledAtMs, onScheduled }: StreamingWordProps) {
  const [mountedAtMs] = useState(() => Date.now())
  // A negative delay catches late SSE words up to the original answer timeline. Recompute when
  // word count changes so existing words share the compressed schedule too.
  const delayMs = scheduledAtMs - mountedAtMs
  const deadlineMs = scheduledAtMs + STREAMING_WORD_ENTRY_MS

  useEffect(() => {
    onScheduled(ordinal, deadlineMs)
  }, [onScheduled, ordinal, deadlineMs])

  return (
    <span
      className={styles.word}
      style={{ animationDelay: `${delayMs}ms`, animationDuration: `${STREAMING_WORD_ENTRY_MS}ms` }}
      data-word-ordinal={ordinal}
    >
      {runs.map((run, runIndex) => (
        <span
          key={`run-${runIndex}`}
          className={
            [run.code && styles.code, run.strong && styles.strong, run.emphasis && styles.emphasis]
              .filter(Boolean)
              .join(' ') || undefined
          }
        >
          {run.text}
        </span>
      ))}
    </span>
  )
}

export function StreamingDraft({
  content,
  label,
  revealStartedAtMs,
  skipAnimation = false,
  renderMarkdown = false,
  onRevealDeadlineChange,
}: StreamingDraftProps) {
  const deadlineByOrdinalRef = useRef(new Map<number, number>())
  const renderedAtMs = Date.now()
  const isAnimated = !renderMarkdown && !skipAnimation && content.length <= STREAMING_CHARACTER_ANIMATION_LIMIT
  const tokens = isAnimated ? streamingTokens(content) : []
  const wordCount = tokens.filter((token) => token.kind === 'word').length

  const handleWordScheduled = useCallback(
    (ordinal: number, deadlineMs: number) => {
      deadlineByOrdinalRef.current.set(ordinal, deadlineMs)
      if (!onRevealDeadlineChange || deadlineByOrdinalRef.current.size < wordCount) return
      let latestDeadlineMs = 0
      for (let index = 0; index < wordCount; index += 1) {
        const wordDeadlineMs = deadlineByOrdinalRef.current.get(index)
        if (wordDeadlineMs === undefined) return
        latestDeadlineMs = Math.max(latestDeadlineMs, wordDeadlineMs)
      }
      onRevealDeadlineChange(content, latestDeadlineMs)
    },
    [content, onRevealDeadlineChange, wordCount]
  )

  useEffect(() => {
    if ((isAnimated && wordCount > 0) || !onRevealDeadlineChange) return
    onRevealDeadlineChange(content, Date.now())
  }, [content, isAnimated, onRevealDeadlineChange, wordCount])

  let wordOrdinal = 0

  return (
    <div
      className={styles.root}
      role="group"
      aria-label={label}
      aria-busy="true"
      /* The characters arrive one at a time; announcing each would be unusable. The persisted
         message that replaces this draft is what assistive technology reads. */
      aria-live="off"
      data-animated={isAnimated}
      data-sara-chat-draft="true"
    >
      {isAnimated ? (
        <p className={styles.text}>
          {tokens.map((token) => {
            if (token.kind === 'space') return token.text

            const ordinal = wordOrdinal
            wordOrdinal += 1
            const scheduledAt =
              (revealStartedAtMs ?? renderedAtMs) + ordinal * streamingWordStaggerMs(wordCount)

            return (
              <StreamingWord
                key={`word-${ordinal}`}
                ordinal={ordinal}
                runs={token.runs}
                scheduledAtMs={scheduledAt}
                onScheduled={handleWordScheduled}
              />
            )
          })}
        </p>
      ) : (
        <MarkdownBody content={content} density="chat-reply" />
      )}
    </div>
  )
}
