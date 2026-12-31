/**
 * Acceptance test for the background-handoff / re-attach path (plan item 3.7).
 *
 * ## Why this exists
 *
 * The chat foreground budget is 180s (`waitForCanonicalAgentChatReply`'s `params.timeoutMs`
 * default, `apps/core/src/routes/chat/stream.ts`; restored from a silently-drifted 25s,
 * see `chatForegroundBudget.test.ts`). At 180s, only a turn that runs for three minutes ever
 * crosses into background handoff, so an ordinary turn essentially never walks the re-attach code
 * path any more. That makes "no defect observed" indistinguishable from "the path was never
 * exercised" for any measurement that waits for a natural handoff — see
 * internal notes for the
 * full investigation this replaces as an ongoing observation.
 *
 * This test forces the handoff instead of waiting for one, so the path is exercised on every run
 * regardless of how fast real turns are that day.
 *
 * ## How the handoff is forced
 *
 * `waitForCanonicalAgentChatReply` already accepts a caller-supplied `params.timeoutMs` override;
 * nothing in the ordinary request path passes it. This test is the caller: `stream.ts` reads an
 * optional `x-sara-chat-test-timeout-ms` request header and forwards it as that override, but only
 * when the server process has `SARA_CHAT_TEST_TIMEOUT_OVERRIDE_ENABLED=1` set (never true in
 * production and not set on the deployed dev-preview process by default — see the nightly workflow
 * for where that has to be turned on for this test to be able to run against a live deployment).
 * The override can only ever *shorten* the 180s budget, never extend it, so it cannot change
 * ordinary-request behavior even if the header leaked into a real client. The Next.js API proxy
 * (`apps/web/src/app/api/_core-proxy.ts`, `buildCoreForwardHeaders`) forwards this one header
 * unconditionally; Core is the only place that gates whether it does anything.
 *
 * The header is attached with `context.route(...).continue({ headers })` — a request-side rewrite.
 * Playwright hands the (unmodified) response straight to the page; this script never reads,
 * buffers, or tees the SSE body itself.
 *
 * ## Why not `response.body.tee()`
 *
 * Every harness built during the 2026-08-19 investigation that observed the SSE body via
 * `response.body.tee()` manufactured the exact defect it was trying to observe: a tee'd branch's
 * `cancel()` does not resolve while the sibling branch is still open, and the real app calls
 * `reader.cancel()` the instant it parses `event: done` — so an uncancelled sibling reader hangs
 * the app's own teardown forever. This test never creates a competing in-page reader. The only
 * in-page observation is a DOM read (`data-sara-chat-message`), which never holds a stream reader.
 * To confirm the handoff was actually forced (not just that the turn happened to finish quickly),
 * this test reads the *already-finished* first request's body once via the raw CDP `Network.
 * getResponseBody`, called only after `Network.loadingFinished` — Chrome's own network stack has
 * already buffered that response independently of the page's JS realm by then, so this creates no
 * reader and has no interaction with the page's own `fetch`/`ReadableStream` machinery at all.
 *
 * A DB-level check was considered and rejected: `chat_turn.status` has a `'background'` enum value,
 * but nothing in the foreground-timeout handoff path (`stream.ts`) ever writes it — that value is
 * written only by `ChatTurnLifecycleService.markBackgroundDependency`, an unrelated mechanism for a
 * turn waiting on a sub-task (e.g. Evidence Research). A turn that crosses the foreground budget
 * stays `status = 'running'` in the database for its entire lifetime; the "handoff" is purely an
 * HTTP-response-level event (the `chat_background_handoff` `working_state` SSE frame plus the
 * request ending), never a persisted status change. Polling for `status = 'background'` here would
 * silently never fire and every run would read as COULD-NOT-MEASURE regardless of whether the
 * defect exists — measured directly while building this test.
 *
 * ## Three outcomes, not two
 *
 * A harness that cannot tell "the product is broken" from "the harness is broken" is not a safety
 * net. Every assertion below is labeled with which of three outcomes it represents:
 *
 *   - COULD-NOT-MEASURE  — the harness itself did not get far enough to ask the real question
 *                           (login failed, no turn appeared, the override was not observably
 *                           honored, the background worker never finished the turn, etc). This
 *                           must never be mistaken for a pass or for a confirmed defect.
 *   - DEFECT              — the reply was persisted (`chat_turn.status = 'completed'`,
 *                           `terminal_reason = 'assistant_reply_persisted'`, `final_message_id`
 *                           set) but never appeared on screen, even after a reload.
 *   - PASS                — the exact persisted message id is visible in the DOM after reload.
 *
 * ## Deliberate-failure proof
 *
 * Set `SARA_HANDOFF_TEST_FORCE_WRONG_ASSERTION=1` to make the final DOM assertion check for a
 * deliberately wrong message id instead of the real one. This is a manual lever for verifying the
 * test can actually fail and that the failure message is legible — it is never set by the nightly
 * workflow. Verified directly while building this test: the assertion failure shows the full
 * DEFECT-style message text (real vs. wrong message id, turn id, terminal reason) in the Playwright
 * failure output, so a maintainer reading a failed run never has to guess what it means.
 */

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

import { expect, test, type CDPSession } from '@playwright/test'

import { E2E_AUTH, WEB_BASE_URL } from '../helpers/e2e-env'

const execFileAsync = promisify(execFile)

const OVERRIDE_HEADER = 'x-sara-chat-test-timeout-ms'
const DB_CONTAINER = process.env.SARA_HANDOFF_TEST_DB_CONTAINER || 'supabase_db_web'
const FOREGROUND_TIMEOUT_OVERRIDE_MS = Number(
  process.env.SARA_HANDOFF_TEST_FOREGROUND_TIMEOUT_MS || '3000'
)
const FORCE_WRONG_ASSERTION = process.env.SARA_HANDOFF_TEST_FORCE_WRONG_ASSERTION === '1'
const TURN_TERMINAL_TIMEOUT_MS = Number(
  process.env.SARA_HANDOFF_TEST_TERMINAL_TIMEOUT_MS || '120000'
)
// How long to wait for the *first* /api/chat/stream request to finish. Generous above the forced
// budget: proxy/network overhead plus the server's own teardown work can add a few seconds.
const FIRST_REQUEST_FINISH_TIMEOUT_MS = FOREGROUND_TIMEOUT_OVERRIDE_MS + 20_000

const FIELD_SEP = '\x1f'
const ROW_SEP = '\x1e'

function sqlQuoteLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`
}

async function psql(sql: string): Promise<string[][]> {
  const { stdout } = await execFileAsync(
    'docker',
    [
      'exec',
      DB_CONTAINER,
      'psql',
      '-U',
      'postgres',
      '-v',
      'ON_ERROR_STOP=1',
      '-Atq',
      '-F',
      FIELD_SEP,
      '-R',
      ROW_SEP,
      '-c',
      sql,
    ],
    { maxBuffer: 16 * 1024 * 1024 }
  )
  const trimmed = stdout.replace(/\n$/, '')
  if (!trimmed) return []
  return trimmed
    .split(ROW_SEP)
    .filter((row) => row.length > 0)
    .map((row) => row.split(FIELD_SEP))
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function lookupTestUserId(email: string): Promise<string> {
  const rows = await psql(
    `select id from auth.users where email = ${sqlQuoteLiteral(email)} limit 1;`
  )
  if (rows.length === 0) {
    throw new Error(
      `COULD-NOT-MEASURE: no auth.users row for ${email} — the test-user account this harness ` +
        'depends on is missing or the DB container name is wrong.'
    )
  }
  return rows[0][0]
}

type ChatTurnRow = {
  id: string
  status: string
  terminal_reason: string | null
  final_message_id: string | null
}

async function pollForNewTurn(params: {
  userId: string
  afterIso: string
  intervalMs: number
  timeoutMs: number
}): Promise<ChatTurnRow | null> {
  const deadline = Date.now() + params.timeoutMs
  while (Date.now() < deadline) {
    const rows = await psql(
      `select id, status, terminal_reason, final_message_id from chat_turn
       where requested_by_user_id = ${sqlQuoteLiteral(params.userId)}
         and created_at >= ${sqlQuoteLiteral(params.afterIso)}
       order by created_at asc limit 1;`
    )
    if (rows.length > 0) {
      const [id, status, terminal_reason, final_message_id] = rows[0]
      return {
        id,
        status,
        terminal_reason: terminal_reason || null,
        final_message_id: final_message_id || null,
      }
    }
    await sleep(params.intervalMs)
  }
  return null
}

async function pollTurn(turnId: string): Promise<ChatTurnRow | null> {
  const rows = await psql(
    `select id, status, terminal_reason, final_message_id from chat_turn where id = ${sqlQuoteLiteral(turnId)};`
  )
  if (rows.length === 0) return null
  const [id, status, terminal_reason, final_message_id] = rows[0]
  return {
    id,
    status,
    terminal_reason: terminal_reason || null,
    final_message_id: final_message_id || null,
  }
}

async function pollUntil(
  turnId: string,
  predicate: (turn: ChatTurnRow) => boolean,
  timeoutMs: number,
  intervalMs = 500
): Promise<ChatTurnRow | null> {
  const deadline = Date.now() + timeoutMs
  let last: ChatTurnRow | null = null
  while (Date.now() < deadline) {
    last = await pollTurn(turnId)
    if (last && predicate(last)) return last
    await sleep(intervalMs)
  }
  return last
}

/**
 * Watches raw CDP `Network` events for the first `/api/chat/stream` POST and resolves once that
 * request has finished, with the response body read exactly once via `Network.getResponseBody` —
 * always called after `loadingFinished`/`loadingFailed`, so it reads Chrome's own already-buffered
 * copy rather than creating any reader. Never touches later requests (the re-attach retries).
 */
function watchFirstChatStreamRequest(cdp: CDPSession): Promise<{
  outcome: 'finished' | 'failed' | 'timeout'
  durationMs: number | null
  bodyText: string | null
}> {
  return new Promise((resolve) => {
    let requestId: string | null = null
    let startedAt: number | null = null
    let settled = false

    const finish = (result: {
      outcome: 'finished' | 'failed' | 'timeout'
      durationMs: number | null
      bodyText: string | null
    }) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      cdp.off('Network.requestWillBeSent', onRequest)
      cdp.off('Network.loadingFinished', onFinished)
      cdp.off('Network.loadingFailed', onFailed)
      resolve(result)
    }

    const onRequest = (params: any) => {
      if (requestId) return
      if (params.request?.method !== 'POST') return
      if (
        typeof params.request?.url !== 'string' ||
        !params.request.url.includes('/api/chat/stream')
      )
        return
      requestId = params.requestId
      startedAt = Date.now()
    }

    const onFinished = async (params: any) => {
      if (params.requestId !== requestId) return
      const durationMs = startedAt ? Date.now() - startedAt : null
      let bodyText: string | null = null
      try {
        const body = await cdp.send('Network.getResponseBody' as any, { requestId } as any)
        bodyText = (body as any)?.base64Encoded
          ? Buffer.from((body as any).body, 'base64').toString('utf8')
          : ((body as any)?.body ?? null)
      } catch {
        bodyText = null
      }
      finish({ outcome: 'finished', durationMs, bodyText })
    }

    const onFailed = (params: any) => {
      if (params.requestId !== requestId) return
      const durationMs = startedAt ? Date.now() - startedAt : null
      finish({ outcome: 'failed', durationMs, bodyText: null })
    }

    cdp.on('Network.requestWillBeSent', onRequest)
    cdp.on('Network.loadingFinished', onFinished)
    cdp.on('Network.loadingFailed', onFailed)

    const timer = setTimeout(
      () => finish({ outcome: 'timeout', durationMs: null, bodyText: null }),
      FIRST_REQUEST_FINISH_TIMEOUT_MS
    )
  })
}

test.describe('chat background-handoff / re-attach (forced)', () => {
  test.setTimeout(240_000)

  test('an artificially forced background handoff survives a reload and the persisted reply renders', async ({
    context,
    page,
  }) => {
    // Force the handoff on this test's own /api/chat/stream requests only. This never touches
    // apps/web product code and never reads the response body — it is a request-side header
    // rewrite that Playwright hands straight through.
    await context.route('**/api/chat/stream', async (route) => {
      await route.continue({
        headers: {
          ...route.request().headers(),
          [OVERRIDE_HEADER]: String(FOREGROUND_TIMEOUT_OVERRIDE_MS),
        },
      })
    })

    // Raw CDP Network domain — metadata (and, once finished, a post-hoc buffered body read) only.
    // No tee, no competing in-page reader; see the file header for why that distinction matters.
    const cdp = await context.newCDPSession(page)
    await cdp.send('Network.enable')
    const firstRequestWatch = watchFirstChatStreamRequest(cdp)

    const email = E2E_AUTH.email
    const password = E2E_AUTH.password
    const userId = await lookupTestUserId(email)

    await test.step('log in as the test user', async () => {
      await page.goto(`${WEB_BASE_URL}/login`, { waitUntil: 'domcontentloaded', timeout: 30_000 })
      await page.locator('#email, input[type="email"]').fill(email)
      await page.locator('#password, input[type="password"]').fill(password)
      await page.locator('button[type="submit"]').click()
      await page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 30_000 })
    })

    await test.step('open chat', async () => {
      await page.goto(`${WEB_BASE_URL}/chat`, { waitUntil: 'domcontentloaded', timeout: 30_000 })
      await expect(page.locator('[data-sara-chat-pane="composer"]')).toBeVisible({
        timeout: 60_000,
      })
    })

    const pollStartIso = new Date().toISOString()
    const message = `Handoff-nightly forced test ${Date.now()}: what tasks do I currently have open? List them briefly.`

    await test.step('send a message that will be forced into background handoff', async () => {
      const field = page.locator('[data-sara-chat-pane="composer"] textarea')
      await field.click()
      await field.fill(message)
      await field.press('Enter')
    })

    const newTurn = await pollForNewTurn({
      userId,
      afterIso: pollStartIso,
      intervalMs: 150,
      timeoutMs: 20_000,
    })
    expect(
      newTurn,
      'COULD-NOT-MEASURE: no chat_turn row appeared within 20s of sending the message — the send ' +
        'itself did not reach the database, so the forced-handoff question was never asked.'
    ).not.toBeNull()
    const turnId = newTurn!.id

    await test.step('confirm the handoff was actually forced', async () => {
      const result = await firstRequestWatch
      expect(
        result.outcome,
        `COULD-NOT-MEASURE: the first /api/chat/stream request never finished within ` +
          `${FIRST_REQUEST_FINISH_TIMEOUT_MS}ms of a ${FOREGROUND_TIMEOUT_OVERRIDE_MS}ms forced ` +
          `budget (observed outcome: '${result.outcome}'). Either the request never resolved, or ` +
          'the CDP watcher never saw it — a harness problem, not evidence about the render path.'
      ).toBe('finished')
      expect(
        result.bodyText?.includes('chat_background_handoff'),
        `COULD-NOT-MEASURE: the first request finished in ${result.durationMs}ms but its body does ` +
          `not mention 'chat_background_handoff' — the ${OVERRIDE_HEADER} override was not honored ` +
          '(check SARA_CHAT_TEST_TIMEOUT_OVERRIDE_ENABLED=1 is set on the target Core process), or ' +
          'the turn organically finished within the forced budget before a handoff was needed ' +
          '(raise SARA_HANDOFF_TEST_FOREGROUND_TIMEOUT_MS down further, or accept this run as ' +
          'inconclusive — either way this run cannot test the re-attach path).'
      ).toBe(true)
    })

    const terminalTurn =
      await test.step('wait for the reply to persist in the background', async () => {
        const terminal = await pollUntil(
          turnId,
          (turn) =>
            turn.status === 'completed' || turn.status === 'failed' || turn.status === 'cancelled',
          TURN_TERMINAL_TIMEOUT_MS
        )
        expect(
          terminal?.status,
          `COULD-NOT-MEASURE: chat_turn ${turnId} did not reach a terminal status within ` +
            `${TURN_TERMINAL_TIMEOUT_MS}ms of the forced handoff. The background worker may be stalled ` +
            'or unavailable — this is a harness/infrastructure question, not evidence about the ' +
            're-attach rendering path.'
        ).toBe('completed')
        expect(
          terminal?.terminal_reason,
          `COULD-NOT-MEASURE: chat_turn ${turnId} completed with terminal_reason ` +
            `'${terminal?.terminal_reason}', not 'assistant_reply_persisted' — the turn did not end the ` +
            'way this test expects, so the render question below cannot be asked meaningfully.'
        ).toBe('assistant_reply_persisted')
        expect(
          terminal?.final_message_id,
          `COULD-NOT-MEASURE: chat_turn ${turnId} completed with assistant_reply_persisted but no ` +
            'final_message_id — nothing to look for on screen.'
        ).not.toBeNull()
        return terminal!
      })

    const realMessageId = terminalTurn.final_message_id as string
    const messageIdToAssert = FORCE_WRONG_ASSERTION
      ? '00000000-0000-4000-8000-000000000000'
      : realMessageId

    await test.step('reload and confirm the persisted reply renders on screen', async () => {
      await page.reload({ waitUntil: 'domcontentloaded' })
      await expect(page.locator('[data-sara-chat-pane="composer"]')).toBeVisible({
        timeout: 60_000,
      })

      const rendered = page.locator(`[data-sara-chat-message="${messageIdToAssert}"]`)
      await expect(
        rendered,
        FORCE_WRONG_ASSERTION
          ? 'DELIBERATE-FAILURE-PROOF: asserting against a deliberately wrong message id ' +
              `(${messageIdToAssert}) instead of the real persisted reply (${realMessageId}) — this ` +
              'run is expected to fail; SARA_HANDOFF_TEST_FORCE_WRONG_ASSERTION must never be set on ' +
              'the nightly schedule.'
          : `DEFECT: chat_turn ${turnId} persisted final_message_id ${realMessageId} ` +
              "(status='completed', terminal_reason='assistant_reply_persisted') but " +
              `[data-sara-chat-message="${realMessageId}"] is not present after a reload of the thread. ` +
              'The reply reached the database and never reached the screen — the exact ' +
              'background-handoff / re-attach shape this test exists to catch.'
      ).toHaveCount(1)
    })
  })
})
