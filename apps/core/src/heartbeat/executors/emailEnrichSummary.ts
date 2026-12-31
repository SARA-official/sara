import { updateHeartbeatCorrespondence, heartbeatEmailScope } from '../../db/repositories/emailMessage'
import {OperationError} from '../../utils/errors'
import { type Kysely, type Selectable, type UpdateObjectExpression } from 'kysely'
import type {Database} from '../../config/database'
import {emailTriageService} from '../../services/EmailTriageService'
import {emailReplyJudgmentSourceHash} from '../../services/EmailReplyJudgmentService'

type Message=Selectable<Database['email_message']>
function extractActionItems(bodyText: string | null): string[] {
  if (!bodyText) {
    return []
  }

  return bodyText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^(todo|action|next step|please|follow up)/i.test(line))
    .slice(0, 5)
}

/** The heartbeat's existing summary prompt, runtime/fallback and coverage extraction. */
export async function runEmailEnrichSummary(message:Message,triageSettings:Awaited<ReturnType<typeof emailTriageService.getEffectiveSettings>>,force=false){
    let summary: string | null = null
    const actionItems = extractActionItems(message.body_text)
    const deterministic = await emailTriageService.evaluateMessage(
      {
        tenant_id: message.tenant_id,
        user_id: message.user_id,
        email_message_id: message.id,
        subject: message.subject,
        snippet: message.snippet,
        body_text: message.body_text,
        from_addr: message.from_addr,
        flags: (message.flags ?? {}) as Record<string, any>,
      },
      triageSettings
    )
    if(force&&deterministic.reasons.some(reason=>reason.signal==='sender_policy_deny'))
      throw new OperationError('The sender policy forbids AI processing of this mail.','SUMMARY_SENDER_POLICY_DENIED',403)
    const fullText = message.body_clean_text || message.body_text || ''
    const aiStep = await emailTriageService.runAiStep({
      message: {
        tenant_id: message.tenant_id,
        user_id: message.user_id,
        id: message.id,
        subject: message.subject,
        snippet: message.snippet,
        body_text: fullText,
        body_clean_text: message.body_clean_text,
        from_addr: message.from_addr,
        to_addrs: message.to_addrs,
        cc_addrs: message.cc_addrs,
        received_at: message.received_at,
        sent_at: message.sent_at,
      },
      deterministic,
      settings: triageSettings,
      summary,
      action_items: actionItems,
      force,
      summaryRequested:true,
    })
    const parsedOutput = aiStep.trace?.fallback_used ? null : aiStep.trace?.parsed_output
    const modelBody = fullText
    const prompt = aiStep.trace?.user_prompt ?? ''
    // Coverage is the actual input, not an assumption that a stored summary read the whole mail.
    let suppliedBody = ''
    if (aiStep.m7) {
      // M7 serializes the complete message as JSON; escaped line breaks are not substrings.
      try {
        const supplied = JSON.parse(prompt)
        const covered = supplied.mail?.body_clean_text || supplied.mail?.body_text
        if (typeof covered === 'string' && covered === modelBody) suppliedBody = modelBody
      } catch { /* An unavailable/invalid M7 prompt is not complete-body evidence. */ }
    } else {
      suppliedBody = modelBody && prompt.includes(modelBody)
        ? modelBody : modelBody && prompt.includes(modelBody.slice(0, 4000)) ? modelBody.slice(0, 4000) : ''
    }
    const inputChars = Array.from(suppliedBody).length
    const totalChars = Array.from(modelBody || fullText).length
    const candidateSummary = parsedOutput && typeof parsedOutput.summary === 'string'
      ? parsedOutput.summary.trim() : null
    if (candidateSummary && inputChars > 0 && candidateSummary !== message.snippet?.trim()
      && candidateSummary !== suppliedBody.trim()) summary = candidateSummary
    const contentPreview = {
      source: summary ? 'summary' : (message.snippet || fullText) ? 'literal_start' : 'none',
      source_hash: emailReplyJudgmentSourceHash(message), input_chars: inputChars, total_chars: totalChars,
      truncated: inputChars < totalChars, model: summary ? aiStep.model : null,
    }
    return {summary,actionItems,deterministic,aiStep,contentPreview,parsedOutput,inputChars,totalChars}
}

/** Single persistence door shared by background enrichment and human on-demand. */
export async function writeEmailEnrichSummary(db:Kysely<Database>,message:Message,values:UpdateObjectExpression<Database,'email_message'>){
  return updateHeartbeatCorrespondence(heartbeatEmailScope(message.tenant_id, db), message.id, values, message.user_id)
}
