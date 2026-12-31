import { Label } from './Label'

export interface LabelPreviewProps {
  controlId: string
  label: string
  requiredIndicator?: React.ReactNode
  requiredText: string
}

export function LabelPreview({
  controlId,
  label,
  requiredIndicator,
  requiredText,
}: LabelPreviewProps) {
  return (
    <div>
      <Label htmlFor={controlId}>{label}</Label>
      <input id={controlId} />
      <Label
        htmlFor={`${controlId}-required`}
        required
        requiredIndicator={requiredIndicator}
        requiredText={requiredText}
      >
        {label}
      </Label>
      <input id={`${controlId}-required`} required />
    </div>
  )
}
