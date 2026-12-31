/** The two tags that decide what the owner sees first. Tags are data; this is the one place that names them. */
export const PINNED_TAGS = { questions: 'Frage an den Eigentümer', danger: 'Gefahr' } as const
export type PinnedTag = keyof typeof PINNED_TAGS
export const PINNED: readonly PinnedTag[] = ['questions', 'danger']
