import { Badge, StatusBadge } from './Badge'

export interface BadgePreviewProps {
  label: string
  runningLabel: string
}

export function BadgePreview({ label, runningLabel }: BadgePreviewProps) {
  return (
    <div>
      <Badge tone="info">{label}</Badge>
      <Badge icon={false}>{label}</Badge>
      <StatusBadge status="running" translate={() => runningLabel} />
    </div>
  )
}
