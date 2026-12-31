'use client'

import * as React from 'react'

import { Button } from '../Button'
import { Combobox, type ComboboxOption } from './Combobox'
import styles from './Combobox.module.css'

export interface ComboboxPreviewProps {
  emptyMessage: React.ReactNode
  errorMessage: React.ReactNode
  errorMode?: boolean
  label: string
  loadingMessage: React.ReactNode
  options: readonly ComboboxOption[]
  placeholder: React.ReactNode
  retryLabel: string
  searchLabel: string
  searchPlaceholder: string
  stateLabels: Record<
    'single' | 'multiple' | 'loading' | 'empty' | 'error' | 'disabled' | 'invalid',
    string
  >
}

export function ComboboxPreview({
  emptyMessage,
  errorMessage,
  errorMode = false,
  label,
  loadingMessage,
  options,
  placeholder,
  retryLabel,
  searchLabel,
  searchPlaceholder,
  stateLabels,
}: ComboboxPreviewProps) {
  const [singleValue, setSingleValue] = React.useState<string | null>(null)
  const [multipleValue, setMultipleValue] = React.useState<string[]>([])
  const emptyOptions = React.useCallback(async () => [], [])
  const errorOptions = React.useCallback(
    async () => Promise.reject(new Error('synthetic-preview-error')),
    []
  )
  const pendingOptions = React.useCallback(
    (_query: string, signal: AbortSignal) =>
      new Promise<readonly ComboboxOption[]>((resolve) => {
        signal.addEventListener('abort', () => resolve([]), { once: true })
      }),
    []
  )

  const staticProps = {
    emptyMessage,
    label,
    options,
    placeholder,
    searchLabel,
    searchPlaceholder,
  }
  const asyncProps = {
    emptyMessage,
    errorMessage,
    label,
    loadingMessage,
    placeholder,
    retryLabel,
    searchLabel,
    searchPlaceholder,
  }

  return (
    <div className={styles.previewGrid}>
      <div className={styles.previewExample} data-preview-combobox-state="success-single">
        <p>{stateLabels.single}</p>
        <Combobox
          {...staticProps}
          data-testid="preview-combobox-success-single"
          value={singleValue}
          onValueChange={setSingleValue}
        />
      </div>
      <div className={styles.previewExample} data-preview-combobox-state="success-multiple">
        <p>{stateLabels.multiple}</p>
        <Combobox
          {...staticProps}
          data-testid="preview-combobox-success-multiple"
          multiple
          value={multipleValue}
          onValueChange={setMultipleValue}
        />
      </div>
      <div className={styles.previewExample} data-preview-combobox-state="icon-trigger">
        <p>{stateLabels.multiple}</p>
        <Combobox
          {...staticProps}
          data-testid="preview-combobox-icon-trigger"
          multiple
          showSearch={false}
          trigger={<Button variant="neutral" size="sm" iconOnly icon="action.filterList" aria-label={label} />}
          value={multipleValue}
          onValueChange={setMultipleValue}
        />
      </div>
      <div className={styles.previewExample} data-preview-combobox-state="external-loading">
        <p>{stateLabels.loading}</p>
        <Combobox
          {...asyncProps}
          data-testid="preview-combobox-loading"
          loadOptions={pendingOptions}
          loading
          value={null}
          onValueChange={() => undefined}
        />
      </div>
      <div className={styles.previewExample} data-preview-combobox-state="empty">
        <p>{stateLabels.empty}</p>
        <Combobox
          {...asyncProps}
          data-testid="preview-combobox-empty"
          loadOptions={emptyOptions}
          value={null}
          onValueChange={() => undefined}
        />
      </div>
      <div
        className={styles.previewExample}
        data-preview-combobox-state="error"
        data-preview-combobox-error-active={errorMode || undefined}
      >
        <p id="design-system-combobox-load-error" role={errorMode ? 'alert' : undefined}>
          {stateLabels.error}
        </p>
        <Combobox
          {...asyncProps}
          data-testid="preview-combobox-error"
          loadOptions={errorOptions}
          invalid={errorMode || undefined}
          aria-describedby={errorMode ? 'design-system-combobox-load-error' : undefined}
          aria-errormessage={errorMode ? 'design-system-combobox-load-error' : undefined}
          value={null}
          onValueChange={() => undefined}
        />
      </div>
      <div className={styles.previewExample} data-preview-combobox-state="disabled">
        <p>{stateLabels.disabled}</p>
        <Combobox
          {...staticProps}
          data-testid="preview-combobox-disabled"
          disabled
          value={null}
          onValueChange={() => undefined}
        />
      </div>
      <div className={styles.previewExample} data-preview-combobox-state="invalid">
        <p>{stateLabels.invalid}</p>
        <Combobox
          {...staticProps}
          data-testid="preview-combobox-invalid"
          invalid
          aria-describedby="design-system-combobox-error"
          aria-errormessage="design-system-combobox-error"
          value={null}
          onValueChange={() => undefined}
        />
        {/* Below the control, matching where Field renders an error message. */}
        <p id="design-system-combobox-error">{errorMessage}</p>
      </div>
    </div>
  )
}
