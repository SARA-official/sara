import { PendingSlot } from './PendingSlot'

export interface PendingSlotPreviewProps {
  /** Localized label of a slot whose data does not exist yet. */
  label: string
  /** Localized sample value that stands for data that does exist. */
  deliveredValue: string
}

/** Every variant once, plus the delivered case where the children replace the marker. */
export function PendingSlotPreview({ label, deliveredValue }: PendingSlotPreviewProps) {
  return (
    <div>
      <PendingSlot label={label} />
      <p>
        <PendingSlot inline label={label} />
      </p>
      <PendingSlot label={label} mark>
        <span>{deliveredValue}</span>
      </PendingSlot>
      <PendingSlot label={label} variant="quiet" />
      <p>
        <PendingSlot inline label={label} variant="quiet" />
      </p>
      <p>
        <span>{deliveredValue}</span> <PendingSlot label={label} variant="dot" />
      </p>
      <p>
        <PendingSlot inline label={label} variant="quiet">
          <span>{deliveredValue}</span>
        </PendingSlot>
      </p>
    </div>
  )
}
