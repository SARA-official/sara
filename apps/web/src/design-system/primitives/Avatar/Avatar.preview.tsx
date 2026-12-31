import { Avatar } from './Avatar'

export interface AvatarPreviewProps {
  firstName: string
  placeholderLabel: string
  adjacentName: string
}

export function AvatarPreview({ firstName, placeholderLabel, adjacentName }: AvatarPreviewProps) {
  return (
    <div>
      <Avatar name={firstName} size="2xs" />
      <Avatar name={firstName} size="compact" />
      <Avatar name={firstName} size="chat" />
      <Avatar name={firstName} />
      <Avatar name={firstName} size="disc" />
      <Avatar name={firstName} size="stage" />
      <Avatar label={placeholderLabel} />
      <span>
        <Avatar name={adjacentName} decorative /> {adjacentName}
      </span>
    </div>
  )
}
