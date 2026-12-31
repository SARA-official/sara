import { Button } from '../Button'
import { SaraIcon } from '../../icons'
import { Textarea } from './Textarea'

const sizes = ['xs', 'sm', 'md', 'lg'] as const

export interface TextareaPreviewProps {
  accessibleLabel: string
  invalidDescription: string
  invalidDescriptionId: string
  placeholder: string
}

export function TextareaPreview({
  accessibleLabel,
  invalidDescription,
  invalidDescriptionId,
  placeholder,
}: TextareaPreviewProps) {
  return (
    <div>
      <p id={invalidDescriptionId} role="alert">
        {invalidDescription}
      </p>
      {sizes.map((size) => (
        <div key={size}>
          <Textarea size={size} rows={size === 'md' ? 6 : 2} aria-label={accessibleLabel} placeholder={placeholder} />
          <Textarea
            size={size}
            aria-label={accessibleLabel}
            aria-describedby={invalidDescriptionId}
            placeholder={placeholder}
            invalid
          />
          <Textarea size={size} aria-label={accessibleLabel} placeholder={placeholder} disabled />
        </div>
      ))}
      <Textarea
        aria-label={accessibleLabel}
        placeholder={placeholder}
        rows={1}
        maxRows={5}
        centeredFrame
        leadingIcon={<SaraIcon decorative name="action.send" size="xs" />}
        trailingAction={<Button variant="primary" iconOnly size="xs" aria-label={accessibleLabel} icon="action.sendUp" />}
      />
      <Textarea appearance="bare" aria-label={accessibleLabel} placeholder={placeholder} />
    </div>
  )
}
