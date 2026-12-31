/** What a cohort or workstream derives from its threads: used when it is stored and when one reader sees part of it. */

export function deriveTopic(summary: string | null): string | null {
  if (!summary) return null
  const parts = summary
    .split('|')
    .map((part) => part.trim())
    .filter(Boolean)
  const topicPart = parts.find((part) => part.toLowerCase().startsWith('topic:'))
  return topicPart
    ? topicPart
        .replace(/^topic:\s*/i, '')
        .trim()
        .slice(0, 120)
    : null
}

export function cohortBusinessStage(outboundRatio: number | null): string {
  if (outboundRatio != null && outboundRatio >= 0.6) return 'outbound_active'
  if (outboundRatio != null && outboundRatio <= 0.4) return 'inbound_active'
  return 'mixed'
}

export function toTopicSeed(subject: string | null, summary: string | null): string {
  const source = (subject || summary || 'conversation').trim().toLowerCase()
  return (
    source
      .replace(/[^a-z0-9äöüß\s-]/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 80) || 'conversation'
  )
}

export function inferBusinessStage(input: {
  subject: string | null
  summary: string | null
  waitingOn: 'us' | 'them' | 'none'
  messageCount: number
  threadCount: number
}): {
  stage: string | null
  confidence: number | null
  activeState: 'active' | 'paused' | 'completed' | 'dormant'
} {
  const text = `${input.subject || ''} ${input.summary || ''}`.toLowerCase()
  if (/invoice|payment|paid|rechnung|angebot|proposal|quote/.test(text)) {
    return {
      stage: input.waitingOn === 'them' ? 'commercial_pending' : 'commercial_active',
      confidence: 72,
      activeState: input.waitingOn === 'none' ? 'active' : 'active',
    }
  }
  if (/kickoff|launch|rollout|implementation|projektstart|start/.test(text)) {
    return {
      stage: 'execution',
      confidence: 68,
      activeState: input.waitingOn === 'none' ? 'active' : 'active',
    }
  }
  if (/intro|introduction|meeting|call|termin|jour fixe/.test(text)) {
    return {
      stage: 'relationship_building',
      confidence: 62,
      activeState: 'active',
    }
  }
  if (input.waitingOn === 'us') {
    return { stage: 'needs_response', confidence: 66, activeState: 'active' }
  }
  if (input.waitingOn === 'them') {
    return { stage: 'awaiting_reply', confidence: 66, activeState: 'active' }
  }
  if (input.threadCount >= 3 && input.messageCount >= 12) {
    return { stage: 'ongoing_work', confidence: 58, activeState: 'active' }
  }
  return { stage: null, confidence: null, activeState: 'active' }
}

export function workstreamActiveState<State extends string>(
  lastThreadAt: Date | null,
  activeState: State
): State | 'dormant' {
  const ageDays = lastThreadAt
    ? Math.max(0, Math.round((Date.now() - lastThreadAt.getTime()) / (1000 * 60 * 60 * 24)))
    : 0
  return ageDays >= 45 ? 'dormant' : activeState
}

export function relationshipStrength(input: {
  messageCount: number
  outboundRatio: number | null
  avgResponseTime: number | null
}): number {
  return Math.min(
    100,
    Number(
      (
        input.messageCount * 1.8 +
        Math.max(0, 1 - Math.abs((input.outboundRatio ?? 0.5) - 0.5) * 2) * 30 +
        (input.avgResponseTime != null ? Math.max(0, 20 - input.avgResponseTime / 360) : 10)
      ).toFixed(2)
    )
  )
}
