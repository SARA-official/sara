import { EmptyState } from './EmptyState'

export interface EmptyStatePreviewProps {
  title: string
  description: string
  actionLabel: string
}

/**
 * The default catalog example is the neutral `empty` state. `partial` carries a warning tone and
 * a dashed icon, which reads as "something went wrong" rather than "there is nothing here yet";
 * it stays available as an explicit tone rather than being the default an empty list shows.
 */
export function EmptyStatePreview({ title, description, actionLabel }: EmptyStatePreviewProps) {
  return (
    <EmptyState
      state="empty"
      title={title}
      description={description}
      action={<button type="button">{actionLabel}</button>}
    />
  )
}
