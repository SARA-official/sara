'use client'

import * as React from 'react'

import styles from './design-system-preview.module.css'
import { LayoutSections } from './layout-sections'
import {
  PREVIEW_COPY,
  PREVIEW_LONG_COPY,
  type PreviewCopy,
  type PreviewLocale,
} from './preview-copy'
import { PreviewErrorBoundary } from './preview-error-boundary'
import { PatternSections } from './pattern-sections'
import { PrimitiveSections } from './primitive-sections'
import { NavigationSections } from './navigation-sections'
import { CanonBSections } from './canon-b-sections'
import { CanonGSections } from './canon-g-sections'
import { CanonHSections } from './canon-h-sections'
import { CanonISections } from './canon-i-sections'
import { CanonKSections } from './canon-k-sections'

import { ThemeReviewControls, useThemeReviewRoot, type ReviewMode } from './theme-review'
import { TokenGalleries } from './token-galleries'
import type { BuiltInThemePresetId } from '@sara/contracts/src/appearance-preferences'

type ThemePreference = 'light' | 'system'
type Density = 'comfortable' | 'compact'
type Contrast = 'normal' | 'high'
type TextScale = 'normal' | 'large' | 'x-large'
type ReadingSpacing = 'normal' | 'increased'
type ReducedMotion = 'system' | 'always'

interface Choice<T extends string> {
  label: string
  value: T
  disabled?: boolean
  detail?: string
}

function ChoiceControl<T extends string>({
  legend,
  name,
  choices,
  value,
  onChange,
}: {
  legend: string
  name: string
  choices: readonly Choice<T>[]
  value: T
  onChange: (value: T) => void
}) {
  return (
    <fieldset className={styles.choiceControl}>
      <legend>{legend}</legend>
      <div className={styles.choiceList}>
        {choices.map((choice) => (
          <label key={choice.value} className={styles.choice}>
            <input
              type="radio"
              name={name}
              value={choice.value}
              checked={value === choice.value}
              disabled={choice.disabled}
              onChange={() => onChange(choice.value)}
            />
            <span>
              {choice.label}
              {choice.detail ? <small>{choice.detail}</small> : null}
            </span>
          </label>
        ))}
      </div>
    </fieldset>
  )
}

function BooleanControl({
  legend,
  name,
  value,
  copy,
  onChange,
}: {
  legend: string
  name: string
  value: boolean
  copy: PreviewCopy
  onChange: (value: boolean) => void
}) {
  return (
    <ChoiceControl
      legend={legend}
      name={name}
      value={value ? 'on' : 'off'}
      onChange={(next) => onChange(next === 'on')}
      choices={[
        { value: 'off', label: copy.off },
        { value: 'on', label: copy.on },
      ]}
    />
  )
}

export function DesignSystemPreview() {
  const [locale, setLocale] = React.useState<PreviewLocale>('en')
  const [theme, setTheme] = React.useState<ThemePreference>('light')
  const [density, setDensity] = React.useState<Density>('comfortable')
  const [contrast, setContrast] = React.useState<Contrast>('normal')
  const [textScale, setTextScale] = React.useState<TextScale>('normal')
  const [readingSpacing, setReadingSpacing] = React.useState<ReadingSpacing>('normal')
  const [reducedMotion, setReducedMotion] = React.useState<ReducedMotion>('system')
  const [preset, setPreset] = React.useState<BuiltInThemePresetId>('sara-calm')
  const [mode, setMode] = React.useState<ReviewMode>('light')
  const [longText, setLongText] = React.useState(false)
  const [focusMode, setFocusMode] = React.useState(false)
  const [errorMode, setErrorMode] = React.useState(false)
  const reviewRoot = React.useMemo(
    () => ({ preset, mode, density, contrast, textScale, readingSpacing, reducedMotion }),
    [preset, mode, density, contrast, textScale, readingSpacing, reducedMotion],
  )
  useThemeReviewRoot(reviewRoot)
  const copy = longText ? PREVIEW_LONG_COPY[locale] : PREVIEW_COPY[locale]
  const boundaryKey = `${locale}-${density}-${contrast}-${textScale}-${readingSpacing}-${reducedMotion}`

  return (
    <main
      className={styles.preview}
      lang={locale}
      data-locale={locale}
      data-theme-preference={theme}
      data-resolved-theme={mode}
      data-theme-preset={preset}
      data-density={density}
      data-contrast={contrast}
      data-text-scale={textScale}
      data-reading-spacing={readingSpacing}
      data-reduced-motion={reducedMotion}
      data-long-text={longText ? 'on' : 'off'}
      data-focus-mode={focusMode ? 'on' : 'off'}
      data-error-mode={errorMode ? 'on' : 'off'}
    >
      <header className={styles.hero}>
        <div>
          <p className={styles.eyebrow}>{copy.internalLabel}</p>
          <h1>{copy.pageTitle}</h1>
          <p>{copy.pageDescription}</p>
        </div>
        <span className={styles.dataBadge}>{copy.noCustomerData}</span>
      </header>

      <aside className={styles.controls} aria-labelledby="preview-controls-title">
        <div className={styles.controlsHeading}>
          <h2 id="preview-controls-title">{copy.controlsTitle}</h2>
          <p>{copy.controlsDescription}</p>
        </div>
        <div className={styles.controlGrid}>
          <ChoiceControl<PreviewLocale>
            legend={copy.locale}
            name="preview-locale"
            value={locale}
            onChange={setLocale}
            choices={[
              { value: 'en', label: copy.languageEnglish },
              { value: 'de', label: copy.languageGerman },
            ]}
          />
          <ThemeReviewControls
            locale={locale}
            preset={preset}
            mode={mode}
            onPresetChange={setPreset}
            onModeChange={setMode}
          />
          <ChoiceControl
            legend={copy.theme}
            name="preview-theme"
            value={theme}
            onChange={(nextTheme) => {
              if (nextTheme !== 'dark') setTheme(nextTheme)
            }}
            choices={[
              { value: 'light', label: copy.themeLight, detail: copy.resolvedTheme },
              { value: 'system', label: copy.themeSystem, detail: copy.resolvedTheme },
              {
                value: 'dark',
                label: copy.themeDark,
                detail: copy.themeDarkFuture,
                disabled: true,
              },
            ]}
          />
          <ChoiceControl
            legend={copy.density}
            name="preview-density"
            value={density}
            onChange={setDensity}
            choices={[
              { value: 'comfortable', label: copy.comfortable },
              { value: 'compact', label: copy.compact },
            ]}
          />
          <ChoiceControl
            legend={copy.contrast}
            name="preview-contrast"
            value={contrast}
            onChange={setContrast}
            choices={[
              { value: 'normal', label: copy.contrastNormal },
              { value: 'high', label: copy.contrastHigh, detail: copy.contrastNoOp },
            ]}
          />
          <ChoiceControl
            legend={copy.textScale}
            name="preview-text-scale"
            value={textScale}
            onChange={setTextScale}
            choices={[
              { value: 'normal', label: copy.textNormal },
              { value: 'large', label: copy.textLarge },
              { value: 'x-large', label: copy.textXLarge },
            ]}
          />
          <ChoiceControl
            legend={copy.readingSpacing}
            name="preview-reading-spacing"
            value={readingSpacing}
            onChange={setReadingSpacing}
            choices={[
              { value: 'normal', label: copy.spacingNormal },
              { value: 'increased', label: copy.spacingIncreased },
            ]}
          />
          <ChoiceControl
            legend={copy.reducedMotion}
            name="preview-reduced-motion"
            value={reducedMotion}
            onChange={setReducedMotion}
            choices={[
              { value: 'system', label: copy.motionSystem },
              { value: 'always', label: copy.motionAlways },
            ]}
          />
          <BooleanControl
            legend={copy.longText}
            name="preview-long-text"
            value={longText}
            copy={copy}
            onChange={setLongText}
          />
          <BooleanControl
            legend={copy.focusMode}
            name="preview-focus-mode"
            value={focusMode}
            copy={copy}
            onChange={setFocusMode}
          />
          <BooleanControl
            legend={copy.errorMode}
            name="preview-error-mode"
            value={errorMode}
            copy={copy}
            onChange={setErrorMode}
          />
        </div>
        <p className={styles.safetyNote}>{copy.syntheticData}</p>
      </aside>

      <section className={styles.catalogue} aria-labelledby="token-galleries-title">
        <div className={styles.catalogueHeading}>
          <h2 id="token-galleries-title">{copy.tokenSection}</h2>
        </div>
        <PreviewErrorBoundary
          sectionName={copy.tokenSection}
          failureLabel={copy.sectionFailed}
          retryLabel={copy.retrySection}
          resetKey={boundaryKey}
        >
          <TokenGalleries copy={copy} />
        </PreviewErrorBoundary>
      </section>

      <section className={styles.catalogue} aria-labelledby="primitive-catalogue-title">
        <div className={styles.catalogueHeading}>
          <h2 id="primitive-catalogue-title">{copy.primitiveSection}</h2>
          <p>{copy.variantsAndStates}</p>
        </div>
        <PrimitiveSections copy={copy} locale={locale} longText={longText} errorMode={errorMode} />
      </section>

      <section className={styles.catalogue} aria-labelledby="pattern-catalogue-title">
        <PatternSections locale={locale} />
      </section>

      <section className={styles.catalogue} aria-labelledby="navigation-catalogue-title">
        <NavigationSections locale={locale} longText={longText} previewCopy={copy} />
      </section>

      <section className={styles.catalogue} aria-labelledby="layout-catalogue-title">
        <LayoutSections locale={locale} longText={longText} previewCopy={copy} />
      </section>

      <section className={styles.catalogue} aria-labelledby="canon-b-catalogue-title">
        <CanonBSections locale={locale} />
      </section>

      <section className={styles.catalogue} aria-labelledby="canon-g-catalogue-title">
        <CanonGSections locale={locale} />
      </section>

      <section className={styles.catalogue} aria-labelledby="canon-h-catalogue-title">
        <CanonHSections locale={locale} />
      </section>

      <section className={styles.catalogue} aria-labelledby="canon-i-catalogue-title">
        <CanonISections locale={locale} />
      </section>

      <section className={styles.catalogue} aria-labelledby="canon-k-catalogue-title">
        <CanonKSections locale={locale} />
      </section>
    </main>
  )
}
