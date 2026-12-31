import { SaraIcon } from '../../icons'
import { Button } from '../Button'
import { Input } from './Input'

const sizes = ['xs', 'sm', 'md', 'lg'] as const

export interface InputPreviewProps {
  accessibleLabel: string
  invalidDescription: string
  invalidDescriptionId: string
  placeholder: string
}

export function InputPreview({
  accessibleLabel,
  invalidDescription,
  invalidDescriptionId,
  placeholder,
}: InputPreviewProps) {
  return (
    <div>
      <p id={invalidDescriptionId} role="alert">
        {invalidDescription}
      </p>
      {sizes.map((size) => (
        <div key={size}>
          <Input size={size} aria-label={accessibleLabel} placeholder={placeholder} />
          <Input
            size={size}
            aria-label={accessibleLabel}
            placeholder={placeholder}
            leadingAdornment={<SaraIcon name="action.search" size="sm" decorative />}
          />
          <Input
            size={size}
            aria-label={accessibleLabel}
            aria-describedby={invalidDescriptionId}
            placeholder={placeholder}
            invalid
          />
          <Input size={size} aria-label={accessibleLabel} placeholder={placeholder} loading />
          <Input size={size} aria-label={accessibleLabel} placeholder={placeholder} disabled />
        </div>
      ))}
      {(['idle', 'invalid', 'loading'] as const).map((state) => (
        <Input
          key={state}
          type="password"
          aria-label={accessibleLabel}
          aria-describedby={state === 'invalid' ? invalidDescriptionId : undefined}
          invalid={state === 'invalid'}
          loading={state === 'loading'}
          trailingAction={
            <Button
              type="button"
              variant="ghost"
              iconOnly
              icon="action.showContext"
              aria-label={accessibleLabel}
            />
          }
        />
      ))}
      <Input appearance="bare" aria-label={accessibleLabel} placeholder={placeholder} />
    </div>
  )
}
