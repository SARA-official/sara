import { InfoPopover } from './InfoPopover'

export interface InfoPopoverPreviewProps {
  label: string
  explanation: string
}

export function InfoPopoverPreview({ label, explanation }: InfoPopoverPreviewProps) {
  return (
    <>
      <InfoPopover label={label}>
        <p>{explanation}</p>
      </InfoPopover>
      <InfoPopover label={label} trigger="text">
        <p>{explanation}</p>
      </InfoPopover>
    </>
  )
}
