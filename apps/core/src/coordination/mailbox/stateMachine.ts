import type {
  MailboxDeliveryState,
  MailboxDeliveryTransition,
  MailboxInteractionState,
  MailboxInteractionTransition,
} from './contracts'
import { MailboxFoundationError } from './errors'

const DELIVERY_TRANSITIONS: Readonly<
  Record<MailboxDeliveryState, readonly MailboxDeliveryState[]>
> = {
  pending: ['delivering'],
  delivering: ['delivered', 'delivery_blocked'],
  delivered: [],
  delivery_blocked: ['delivering'],
}

const INTERACTION_TRANSITIONS: Readonly<
  Record<MailboxInteractionState, readonly MailboxInteractionState[]>
> = {
  open: ['acknowledged', 'replied', 'closed'],
  acknowledged: ['replied', 'closed'],
  replied: ['closed'],
  closed: [],
}

function assertTransition<State extends string>(
  transition: { from: State; to: State },
  allowed: Readonly<Record<State, readonly State[]>>
): void {
  if (!allowed[transition.from].includes(transition.to)) {
    throw new MailboxFoundationError(
      'INVALID_STATE_TRANSITION',
      `Invalid mailbox state transition: ${transition.from} -> ${transition.to}.`
    )
  }
}

export function assertDeliveryTransition(transition: MailboxDeliveryTransition): void {
  assertTransition(transition, DELIVERY_TRANSITIONS)
}

export function assertInteractionTransition(transition: MailboxInteractionTransition): void {
  assertTransition(transition, INTERACTION_TRANSITIONS)
}
