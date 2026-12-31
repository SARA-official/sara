'use client'

import * as React from 'react'

import { cn } from '../../utilities'
import { Label } from '../Label'

import styles from './Field.module.css'

type RequirementProps =
  | {
      required?: false
      requiredIndicator?: never
      requiredText?: never
    }
  | {
      required: true
      requiredIndicator?: React.ReactNode
      requiredText: string
    }

export interface FieldControlProps {
  id?: string
  required?: boolean
  'aria-describedby'?: string
  'aria-errormessage'?: string
  'aria-invalid'?: React.AriaAttributes['aria-invalid']
  'aria-required'?: React.AriaAttributes['aria-required']
}

type FieldRootProps = Omit<React.HTMLAttributes<HTMLDivElement>, 'children'>

export type FieldProps = FieldRootProps &
  RequirementProps & {
    children: React.ReactElement<FieldControlProps>
    controlId?: string
    description?: React.ReactNode
    error?: React.ReactNode
    invalid?: boolean
    label: React.ReactNode
  }

function hasContent(value: React.ReactNode): boolean {
  return value !== undefined && value !== null && value !== false
}

function joinIds(...values: Array<string | undefined>): string | undefined {
  const ids = values
    .flatMap((value) => value?.trim().split(/\s+/u) ?? [])
    .filter((value, index, all) => value.length > 0 && all.indexOf(value) === index)

  return ids.length > 0 ? ids.join(' ') : undefined
}

export const Field = React.forwardRef<HTMLDivElement, FieldProps>(
  (
    {
      children: control,
      className,
      controlId: suppliedControlId,
      description,
      error,
      invalid = false,
      label,
      required,
      requiredIndicator,
      requiredText,
      ...props
    },
    ref
  ) => {
    const generatedId = React.useId()
    const idBase = `sara-field-${generatedId.replace(/:/gu, '')}`
    const controlId = control.props.id ?? suppliedControlId ?? `${idBase}-control`
    const descriptionId = `${idBase}-description`
    const errorId = `${idBase}-error`
    const hasDescription = hasContent(description)
    const hasError = hasContent(error)
    const isInvalid = invalid || hasError
    const describedBy = joinIds(
      control.props['aria-describedby'],
      hasDescription ? descriptionId : undefined,
      hasError ? errorId : undefined
    )

    const wiredControl = React.cloneElement(control, {
      id: controlId,
      required: required ? true : control.props.required,
      'aria-required': required ? true : control.props['aria-required'],
      'aria-invalid': isInvalid ? true : control.props['aria-invalid'],
      'aria-describedby': describedBy,
      'aria-errormessage': hasError
        ? joinIds(control.props['aria-errormessage'], errorId)
        : control.props['aria-errormessage'],
    })

    return (
      <div
        {...props}
        ref={ref}
        className={cn(styles.root, className)}
        data-invalid={isInvalid || undefined}
      >
        {required ? (
          <Label
            htmlFor={controlId}
            required
            requiredIndicator={requiredIndicator}
            requiredText={requiredText!}
          >
            {label}
          </Label>
        ) : (
          <Label htmlFor={controlId}>{label}</Label>
        )}
        {wiredControl}
        {hasDescription ? (
          <p id={descriptionId} className={styles.description}>
            {description}
          </p>
        ) : null}
        {hasError ? (
          <p
            id={errorId}
            className={styles.error}
            role="alert"
            aria-live="polite"
            aria-atomic="true"
          >
            {error}
          </p>
        ) : null}
      </div>
    )
  }
)

Field.displayName = 'Field'
