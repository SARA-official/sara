import { Progress } from './Progress'

export interface ProgressPreviewProps {
  determinateLabel: string
  determinateStatus: string
  indeterminateLabel: string
  indeterminateStatus: string
}

export function ProgressPreview({
  determinateLabel,
  determinateStatus,
  indeterminateLabel,
  indeterminateStatus,
}: ProgressPreviewProps) {
  return (
    <div>
      <Progress label={determinateLabel} statusText={determinateStatus} value={42} />
      <Progress label={indeterminateLabel} statusText={indeterminateStatus} />
    </div>
  )
}
