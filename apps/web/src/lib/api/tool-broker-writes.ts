import { getAuthHeaders } from '@/lib/auth-utils'
import { getApiBaseUrl } from '@/lib/api-config'
import type { ChatControlledWriteProposal } from '@/lib/chat-queries'

interface ControlledWriteResponse {
  status: 'ok'
  write_proposal: ChatControlledWriteProposal
}

export class ControlledWriteRequestError extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message)
    this.name = 'ControlledWriteRequestError'
  }
}

async function requestProposal(
  proposalId: string,
  suffix = '',
  init: RequestInit = {}
): Promise<ChatControlledWriteProposal> {
  const headers = new Headers(await getAuthHeaders())
  if (init.body !== undefined && init.body !== null) {
    headers.set('content-type', 'application/json')
  }
  const response = await fetch(
    `${getApiBaseUrl()}/api/tool-broker/write-proposals/${encodeURIComponent(proposalId)}${suffix}`,
    { ...init, headers, cache: 'no-store' }
  )
  const payload = await response.json().catch(() => null)
  if (!response.ok) {
    const code =
      typeof payload?.error?.code === 'string'
        ? payload.error.code
        : 'CONTROLLED_WRITE_REQUEST_FAILED'
    const message =
      typeof payload?.error?.message === 'string'
        ? payload.error.message
        : 'The proposed change could not be updated safely.'
    throw new ControlledWriteRequestError(code, message)
  }
  if (!payload?.write_proposal) {
    throw new ControlledWriteRequestError(
      'CONTROLLED_WRITE_RESPONSE_INVALID',
      'The proposed change returned an invalid response.'
    )
  }
  return (payload as ControlledWriteResponse).write_proposal
}

export function getControlledWriteProposal(
  proposalId: string
): Promise<ChatControlledWriteProposal> {
  return requestProposal(proposalId)
}

export function confirmControlledWriteProposal(
  proposal: ChatControlledWriteProposal
): Promise<ChatControlledWriteProposal> {
  return requestProposal(proposal.id, '/confirm', {
    method: 'POST',
    body: JSON.stringify({ expected_proposal_hash: proposal.proposal_hash }),
  })
}

export function executeControlledWriteProposal(
  proposal: ChatControlledWriteProposal
): Promise<ChatControlledWriteProposal> {
  if (!proposal.command_id) {
    throw new ControlledWriteRequestError(
      'WRITE_COMMAND_MISSING',
      'The approved change has no executable command.'
    )
  }
  return requestProposal(proposal.id, '/execute', {
    method: 'POST',
    body: JSON.stringify({
      expected_proposal_hash: proposal.proposal_hash,
      expected_command_id: proposal.command_id,
    }),
  })
}

export function cancelControlledWriteProposal(
  proposalId: string
): Promise<ChatControlledWriteProposal> {
  return requestProposal(proposalId, '/cancel', {
    method: 'POST',
    body: JSON.stringify({}),
  })
}
