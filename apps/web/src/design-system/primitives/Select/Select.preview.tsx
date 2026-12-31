import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from './Select'
import styles from './Select.module.css'

export interface SelectPreviewOption {
  disabled?: boolean
  label: React.ReactNode
  value: string
}

export interface SelectPreviewProps {
  accessibleLabel: string
  disabledLabel: string
  errorMode?: boolean
  groupLabel: React.ReactNode
  guidance: React.ReactNode
  invalidDescription: React.ReactNode
  invalidDescriptionId: string
  loadingLabel: string
  options: readonly SelectPreviewOption[]
  placeholder: React.ReactNode
  sizeLabels: Record<'xs' | 'sm' | 'md' | 'lg', string>
  stateLabels: Record<'default' | 'disabled' | 'loading' | 'invalid', string>
}

export function SelectPreview({
  accessibleLabel,
  disabledLabel,
  errorMode = false,
  groupLabel,
  guidance,
  invalidDescription,
  invalidDescriptionId,
  loadingLabel,
  options,
  placeholder,
  sizeLabels,
  stateLabels,
}: SelectPreviewProps) {
  const renderContent = () => (
    <SelectContent>
      <SelectGroup>
        <SelectLabel>{groupLabel}</SelectLabel>
        {options.map((option) => (
          <SelectItem key={option.value} value={option.value} disabled={option.disabled}>
            {option.label}
          </SelectItem>
        ))}
      </SelectGroup>
      <SelectSeparator />
    </SelectContent>
  )

  return (
    <div className={styles.previewGrid}>
      <p className={styles.previewGuidance}>{guidance}</p>
      {(['xs', 'sm', 'md', 'lg'] as const).map((size) => (
        <div key={size} className={styles.previewExample} data-preview-select-size={size}>
          <p>{sizeLabels[size]}</p>
          <Select defaultValue={options[0]?.value}>
            <SelectTrigger size={size} aria-label={`${accessibleLabel}: ${sizeLabels[size]}`}>
              <SelectValue placeholder={placeholder} />
            </SelectTrigger>
            {renderContent()}
          </Select>
        </div>
      ))}
      <div
        className={styles.previewExample}
        data-preview-select-state="default"
        data-preview-select-mode-state={errorMode ? 'invalid' : 'default'}
      >
        <p>{stateLabels.default}</p>
        <Select defaultValue={options[0]?.value} invalid={errorMode}>
          <SelectTrigger
            aria-label={`${accessibleLabel}: ${stateLabels.default}`}
            aria-describedby={errorMode ? `${invalidDescriptionId}-mode` : undefined}
            aria-errormessage={errorMode ? `${invalidDescriptionId}-mode` : undefined}
          >
            <SelectValue placeholder={placeholder} />
          </SelectTrigger>
          {renderContent()}
        </Select>
        {errorMode ? (
          <p id={`${invalidDescriptionId}-mode`} role="alert" data-preview-select-error="active">
            {invalidDescription}
          </p>
        ) : null}
      </div>
      <p id={invalidDescriptionId}>{invalidDescription}</p>
      <div className={styles.previewExample} data-preview-select-state="invalid">
        <p>{stateLabels.invalid}</p>
        <Select invalid>
          <SelectTrigger
            aria-label={`${accessibleLabel}: ${stateLabels.invalid}`}
            aria-describedby={invalidDescriptionId}
            aria-errormessage={invalidDescriptionId}
          >
            <SelectValue placeholder={placeholder} />
          </SelectTrigger>
          {renderContent()}
        </Select>
      </div>
      <div className={styles.previewExample} data-preview-select-state="disabled">
        <p>{stateLabels.disabled}</p>
        <Select disabled>
          <SelectTrigger aria-label={disabledLabel}>
            <SelectValue placeholder={placeholder} />
          </SelectTrigger>
          {renderContent()}
        </Select>
      </div>
      <div className={styles.previewExample} data-preview-select-state="loading">
        <p>{stateLabels.loading}</p>
        <Select loading>
          <SelectTrigger aria-label={loadingLabel}>
            <SelectValue placeholder={placeholder} />
          </SelectTrigger>
          {renderContent()}
        </Select>
      </div>
    </div>
  )
}
