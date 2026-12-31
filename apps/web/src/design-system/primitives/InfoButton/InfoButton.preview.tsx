import { InfoButton } from './InfoButton'

export interface InfoButtonPreviewProps {
  accessibleName: string
  disabledAccessibleName: string
}

export function InfoButtonPreview({ accessibleName, disabledAccessibleName }: InfoButtonPreviewProps) {
  return (
    <div>
      <InfoButton aria-label={accessibleName} />
      <InfoButton aria-label={disabledAccessibleName} disabled />
    </div>
  )
}
