'use client'

/**
 * Answering a controlled write proposal.
 *
 * The proposal does not travel in `message_params`: the tool broker owns it and the chat row only
 * carries the canonical runtime snapshot it appears in. So answering it is a tool-broker call, not
 * a chat mutation, and this module is the seam between the two.
 *
 * Approving **confirms** the proposal. It does not execute it: execution is a second, separately
 * guarded call that needs the command the confirmation mints, and the reader's answer is a
 * confirmation, not an instruction to run something the backend has not yet prepared.
 *
 * The confirmation carries the proposal's own hash, so a proposal that changed underneath the
 * reader is refused by the backend rather than answered on a stale preview.
 */

import { useMutation, useQueryClient } from '@tanstack/react-query'

import {
  cancelControlledWriteProposal,
  confirmControlledWriteProposal,
} from '@/lib/api/tool-broker-writes'
import type { ChatControlledWriteProposal } from '@/lib/chat-queries'

import { chatScreenQueryKeys } from '../model/query-keys'
import type { WriteProposalAnswer } from '../panes/conversation/WriteProposalCard'

export interface AnswerWriteProposalVariables {
  threadId: string
  proposal: ChatControlledWriteProposal
  answer: WriteProposalAnswer
}

export function useAnswerWriteProposal() {
  const queryClient = useQueryClient()

  return useMutation<ChatControlledWriteProposal, Error, AnswerWriteProposalVariables>({
    mutationFn: ({ proposal, answer }) =>
      answer === 'approve'
        ? confirmControlledWriteProposal(proposal)
        : cancelControlledWriteProposal(proposal.id),
    onSuccess: (_answered, variables) => {
      /* The answered proposal rides on the message row's runtime snapshot, so the turn is what has
         to be re-read for the card to stop offering an answer. */
      queryClient.invalidateQueries({
        queryKey: chatScreenQueryKeys.messages(variables.threadId),
      })
    },
  })
}
