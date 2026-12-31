import { Field } from './Field'

export interface FieldPreviewCopy {
  description: string
  error: string
  label: string
  required: string
}

export interface FieldPreviewProps {
  copy: FieldPreviewCopy
}

export function FieldPreview({ copy }: FieldPreviewProps) {
  return (
    <div>
      <Field label={copy.label} description={copy.description}>
        <input />
      </Field>
      <Field label={copy.label} required requiredText={copy.required} error={copy.error}>
        <input />
      </Field>
    </div>
  )
}
