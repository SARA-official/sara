/**
 * Without zod on purpose: the browser needs these on every page, long before it checks an answer.
 * Import this file by its path there; everything else gets it from the package as before.
 */
export const ACTIVITY_DESTINATION_TYPE_REGISTRY = {
  task: {
    opened: 'task.opened',
    closed: 'task.closed',
  },
  task_board: {
    opened: 'task_board.opened',
    closed: 'task_board.closed',
  },
  note: {
    opened: 'note.opened',
    closed: 'note.closed',
  },
  chat_thread: {
    opened: 'chat_thread.opened',
    closed: 'chat_thread.closed',
  },
  contact: {
    opened: 'contact.opened',
    closed: 'contact.closed',
  },
  company: {
    opened: 'company.opened',
    closed: 'company.closed',
  },
  initiative: {
    opened: 'initiative.opened',
    closed: 'initiative.closed',
  },
  approval: {
    opened: 'approval.opened',
    closed: 'approval.closed',
  },
  // Events carry a neutral title only; the subject is resolved live for the owner (NoAI safe).
  email_message: {
    opened: 'email_message.opened',
    closed: 'email_message.closed',
  },
} as const

export type ActivityDestinationType = keyof typeof ACTIVITY_DESTINATION_TYPE_REGISTRY

export const ACTIVITY_DESTINATION_TYPES = Object.freeze(
  Object.keys(ACTIVITY_DESTINATION_TYPE_REGISTRY) as ActivityDestinationType[]
)

export const ACTIVITY_DESTINATION_LIFECYCLE_ACTIONS = ['opened', 'closed'] as const
export type ActivityDestinationLifecycleAction =
  (typeof ACTIVITY_DESTINATION_LIFECYCLE_ACTIONS)[number]

type ActivityDestinationRegistryEntry =
  (typeof ACTIVITY_DESTINATION_TYPE_REGISTRY)[ActivityDestinationType]

export type ActivityDestinationEventType =
  ActivityDestinationRegistryEntry[ActivityDestinationLifecycleAction]

export function isActivityDestinationType(value: unknown): value is ActivityDestinationType {
  return (
    typeof value === 'string' &&
    Object.prototype.hasOwnProperty.call(ACTIVITY_DESTINATION_TYPE_REGISTRY, value)
  )
}

export function activityDestinationEventType<
  DestinationType extends ActivityDestinationType,
  Action extends ActivityDestinationLifecycleAction,
>(
  destinationType: DestinationType,
  action: Action
): (typeof ACTIVITY_DESTINATION_TYPE_REGISTRY)[DestinationType][Action] {
  return ACTIVITY_DESTINATION_TYPE_REGISTRY[destinationType][action]
}
