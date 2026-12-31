import { useCallback, useEffect, useRef, useState } from 'react'
import {
  getEmailWorkspaceDetail,
  summarizeEmail,
  type EmailSummarizeResult,
} from '@/lib/api/email-gate-emails'

const POLL_INTERVAL_MS = 2_000
const POLL_MAX_MS = 60_000
const REPEAT_POST_MIN_MS = 10_000

export type SummarizePhase = 'idle' | 'loading' | 'processing' | 'error'
export type SummarizeErrorKind =
  | 'invalid'
  | 'policy'
  | 'notFound'
  | 'changed'
  | 'unavailable'
  | 'incomplete'
  | 'failed'
  | 'timeout'
  | 'generic'

/**
 * Core contract (EmailSummaryOnDemandService): 400 invalid, 403 forbidden (HUMAN_SUMMARY_REQUIRED, SUMMARY_AI_POLICY_DENIED),
 * 404 MAILBOX_NOT_FOUND, 409 SUMMARY_SOURCE_CHANGED / REQUEST_ID_CONFLICT, 424 SUMMARY_UNAVAILABLE (the model returned no valid
 * summary) or SUMMARY_CONTEXT_INCOMPLETE (only this one means the mail body is not fully read), 502/503 temporary.
 */
export function summarizeErrorKind(code: string | undefined, httpStatus: number): SummarizeErrorKind {
  if (code === 'SUMMARY_CONTEXT_INCOMPLETE') return 'incomplete'
  if (code === 'SUMMARY_SOURCE_CHANGED' || code === 'REQUEST_ID_CONFLICT' || httpStatus === 409) return 'changed'
  if (code === 'SUMMARY_UNAVAILABLE' || httpStatus === 424) return 'unavailable'
  if (httpStatus === 400) return 'invalid'
  if (httpStatus === 403) return 'policy'
  if (httpStatus === 404) return 'notFound'
  if (httpStatus === 502 || httpStatus === 503) return 'failed'
  return 'generic'
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/**
 * One human requested summary per click. One request_id per attempt; 202 is followed by re-reading the detail
 * (and at most one repeat of the SAME request_id per 10 s while the detail still has no summary), up to 60 s.
 * A terminal error is never retried automatically: the next click uses a NEW request_id.
 */
export function useEmailSummarize(
  emailId: string | null,
  onSummary: (emailId: string, summary: string) => void
) {
  const [phase, setPhase] = useState<SummarizePhase>('idle')
  const [errorKind, setErrorKind] = useState<SummarizeErrorKind | null>(null)
  const runToken = useRef(0)
  const inFlight = useRef(false)
  const onSummaryRef = useRef(onSummary)
  onSummaryRef.current = onSummary

  // Another mail (or unmount) abandons the running attempt; the server keeps its own claim.
  useEffect(() => {
    return () => {
      runToken.current += 1
      inFlight.current = false
      setPhase('idle')
      setErrorKind(null)
    }
  }, [emailId])

  const start = useCallback(async () => {
    if (!emailId || inFlight.current) return
    inFlight.current = true
    const token = ++runToken.current
    const alive = () => runToken.current === token
    const requestId = crypto.randomUUID()
    setErrorKind(null)
    setPhase('loading')
    const fail = (kind: SummarizeErrorKind) => {
      if (!alive()) return
      setErrorKind(kind)
      setPhase('error')
    }
    const done = (summary: string | null) => {
      if (!alive()) return
      if (summary?.trim()) {
        onSummaryRef.current(emailId, summary)
        setPhase('idle')
      } else {
        fail('generic')
      }
    }
    try {
      let result: EmailSummarizeResult = await summarizeEmail(emailId, requestId)
      let lastPostAt = Date.now()
      const startedAt = lastPostAt
      while (alive()) {
        if (result.status === 'completed' || result.status === 'existing') return done(result.ai_summary)
        if (result.status === 'error') return fail(summarizeErrorKind(result.code, result.httpStatus))
        // processing
        setPhase('processing')
        if (Date.now() - startedAt >= POLL_MAX_MS) return fail('timeout')
        await wait(POLL_INTERVAL_MS)
        if (!alive()) return
        const detail = await getEmailWorkspaceDetail(emailId)
        if (!alive()) return
        if (detail.ai_summary?.trim()) return done(detail.ai_summary)
        if (Date.now() - lastPostAt >= REPEAT_POST_MIN_MS) {
          lastPostAt = Date.now()
          result = await summarizeEmail(emailId, requestId)
        } else {
          result = { status: 'processing', ai_summary: null, httpStatus: 202 }
        }
      }
    } catch {
      fail('generic')
    } finally {
      if (alive()) inFlight.current = false
    }
  }, [emailId])

  return { phase, errorKind, start }
}
