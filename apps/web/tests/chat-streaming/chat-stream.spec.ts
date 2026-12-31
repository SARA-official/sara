/**
 * The four streaming flows, in a real browser (G4 row 4.6).
 *
 * These exist because the stream session's hardest promises are not promises about a function's
 * return value — they are promises about what happens to a *running* turn when the browser does
 * something to it: the connection drops mid-sentence, the reader leaves the route and comes back,
 * the tab loses focus. A jsdom unit test can drive the session object, but it cannot reproduce a
 * real `fetch` body ending early, a real client-side navigation remounting the screen, or a real
 * `visibilitychange`. That is what this suite is for, and it is why it runs against an actual Next
 * dev server.
 *
 * What is *not* real here is the backend: Core does not run in this worktree, so `/api/**` is
 * intercepted and the SSE frames are scripted (`tests/helpers/chat-preview.ts`). The transport, the
 * session, the query cache and the rendering are the shipped ones.
 *
 * One limitation is worth stating plainly, because a later reader will otherwise assume more
 * fidelity than there is: Playwright's `route.fulfill` delivers a response body as one unit, so a
 * scripted stream arrives complete rather than frame by frame. Every assertion below is therefore
 * about *what* the runtime does with a sequence — the resume header it sends, whether the tail is
 * appended or duplicated, whether a second run starts — and never about the timing between frames.
 * Frame-level timing stays covered by `features/chat/data/__tests__/stream-session.test.ts`.
 *
 * The other thing to know while reading: an answer reaches the transcript by being *read back from
 * the thread*. A `persisted_message` frame makes the screen invalidate the messages query rather
 * than paint the draft into the transcript, which is why every scenario registers its answer with
 * `preview.answer(...)` at the moment it streams it.
 */

import { expect, test, type Page } from '@playwright/test'

import {
  CHAT_PREVIEW_THREAD_ID,
  fulfillStream,
  installChatPreview,
  seedPreviewSession,
  sse,
  type ChatPreview,
} from '../helpers/chat-preview'
import { WEB_BASE_URL } from '../helpers/e2e-env'

const STREAM_ROUTE = '**/api/chat/stream'
const HEAD = 'The framework contract runs until the end of the quarter'
const TAIL = ' and renews unless it is cancelled.'
const ANSWER = HEAD + TAIL

/** A working-state frame gives the run an id, which is what makes an interruption resumable. */
const WORKING_STATE = sse('working_state', {
  session_id: 'preview-session-1',
  run_id: 'preview-run-1',
  state: 'running',
  phase: 'running',
})

const PERSISTED = (content: string) =>
  sse('persisted_message', {
    message: {
      id: '00000000-0000-4000-8000-00000000b002',
      thread_id: CHAT_PREVIEW_THREAD_ID,
      role: 'assistant',
      content,
      created_at: '2026-08-08T10:00:00.000Z',
      semantic_type: 'plain',
      message_key: null,
      message_params: {},
      sources: [],
    },
  })

/** A complete turn: content, the persisted answer, and the terminal signal. */
function completeTurn(content: string): string {
  return WORKING_STATE + sse('content', { content }) + PERSISTED(content) + sse('done', {})
}

async function openChat(page: Page) {
  await page.goto('/chat', { waitUntil: 'domcontentloaded' })
  await expect(page.locator('[data-sara-chat-pane="composer"]')).toBeVisible({ timeout: 180_000 })
}

/** Types a question and presses ⏎ — the one door, driven the way a reader drives it. */
async function send(page: Page, text = 'What does the contract say?') {
  const field = page.locator('[data-sara-chat-pane="composer"] textarea')
  await field.click()
  await field.fill(text)
  await field.press('Enter')
}

function conversation(page: Page) {
  return page.locator('[data-sara-chat-pane="conversation"]')
}

/** Every occurrence of the answer's opening clause. More than one is a duplicated answer. */
async function headOccurrences(page: Page): Promise<number> {
  return (await conversation(page).innerText()).split(HEAD).length - 1
}

let preview: ChatPreview

test.beforeEach(async ({ context, page }) => {
  await seedPreviewSession(context, WEB_BASE_URL)
  preview = await installChatPreview(page)
})

/**
 * Scenario 1 — the connection drops mid-message.
 *
 * The first response ends without a `done` frame, which is what an interrupted stream looks like on
 * the wire. The transport must re-issue the same turn under `X-Chat-Stream-Resume: 1`, and the
 * second response carries only the tail. The answer has to read as one sentence: the head must not
 * appear twice, and the tail must not be lost.
 */
test('a stream interrupted mid-message resumes without duplicating or losing text', async ({
  page,
}) => {
  const resumeHeaders: (string | undefined)[] = []

  await page.route(STREAM_ROUTE, (route) => {
    const attempt = resumeHeaders.length
    resumeHeaders.push(route.request().headers()['x-chat-stream-resume'])

    // Attempt 0 stops after the head — no `done`, no `persisted_message`.
    if (attempt === 0)
      return fulfillStream(route, WORKING_STATE + sse('content', { content: HEAD }))

    preview.answer(ANSWER)
    return fulfillStream(
      route,
      sse('content', { content: TAIL }) + PERSISTED(ANSWER) + sse('done', {})
    )
  })

  await openChat(page)
  await send(page)

  await expect.poll(() => resumeHeaders.length, { timeout: 90_000 }).toBeGreaterThanOrEqual(2)

  // The retry is a resume of the same run, not a second run.
  expect(resumeHeaders[0]).toBeUndefined()
  expect(resumeHeaders[1]).toBe('1')

  await expect(conversation(page)).toContainText(TAIL.trim(), { timeout: 90_000 })
  expect(await headOccurrences(page)).toBe(1)
})

/**
 * Scenario 2 — a finished turn is not re-streamed.
 *
 * Once a run reports `done`, the turn is over. Nothing the screen does afterwards — a re-render, the
 * cache invalidation that reads the answer back, the session settling — may open the stream again,
 * because a second request for a completed turn is a second answer to an answered question.
 */
test('a completed turn is never streamed a second time', async ({ page }) => {
  let streamRequests = 0

  await page.route(STREAM_ROUTE, (route) => {
    streamRequests += 1
    preview.answer(ANSWER)
    return fulfillStream(route, completeTurn(ANSWER))
  })

  await openChat(page)
  await send(page)

  await expect(conversation(page)).toContainText(HEAD, { timeout: 90_000 })
  expect(streamRequests).toBe(1)

  // Give the session, the query cache and every effect a full settling window to misbehave in.
  await page.waitForTimeout(6_000)
  expect(streamRequests).toBe(1)
  expect(await headOccurrences(page)).toBe(1)
})

/**
 * Scenario 3 — leaving the route and coming back.
 *
 * The answer is persisted, so returning has to show it from the thread rather than by running the
 * turn again. This is the flow a whole-thread re-run would turn into a duplicate answer.
 */
test('navigating away and back shows the answer without re-running the turn', async ({ page }) => {
  let streamRequests = 0

  await page.route(STREAM_ROUTE, (route) => {
    streamRequests += 1
    preview.answer(ANSWER)
    return fulfillStream(route, completeTurn(ANSWER))
  })

  await openChat(page)
  await send(page)
  await expect(conversation(page)).toContainText(HEAD, { timeout: 90_000 })

  await page.goto('/settings', { waitUntil: 'domcontentloaded' })
  await expect(page.locator('[data-sara-chat-pane="composer"]')).toHaveCount(0)

  await page.goto(`/chat?conversation=${CHAT_PREVIEW_THREAD_ID}`, { waitUntil: 'domcontentloaded' })
  await expect(page.locator('[data-sara-chat-pane="composer"]')).toBeVisible({ timeout: 180_000 })

  // The answer is read back from the thread, and no stream opens: the turn is finished.
  await expect(conversation(page)).toContainText(HEAD, { timeout: 90_000 })
  await page.waitForTimeout(4_000)
  expect(streamRequests).toBe(1)
  expect(await headOccurrences(page)).toBe(1)
})

/**
 * Scenario 4 — the tab loses and regains focus.
 *
 * A backgrounded tab is the classic source of a duplicated answer: something refetches on focus and
 * the turn runs twice. The run must survive the round trip untouched, and returning must not open a
 * second stream.
 */
test('blurring and refocusing the tab neither restarts nor duplicates the run', async ({
  page,
}) => {
  let streamRequests = 0

  await page.route(STREAM_ROUTE, (route) => {
    streamRequests += 1
    preview.answer(ANSWER)
    return fulfillStream(route, completeTurn(ANSWER))
  })

  await openChat(page)
  await send(page)
  await expect(conversation(page)).toContainText(HEAD, { timeout: 90_000 })

  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' })
    document.dispatchEvent(new Event('visibilitychange'))
    window.dispatchEvent(new Event('blur'))
  })
  await page.waitForTimeout(1_500)

  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' })
    document.dispatchEvent(new Event('visibilitychange'))
    window.dispatchEvent(new Event('focus'))
  })
  await page.waitForTimeout(4_000)

  expect(streamRequests).toBe(1)
  expect(await headOccurrences(page)).toBe(1)
})
