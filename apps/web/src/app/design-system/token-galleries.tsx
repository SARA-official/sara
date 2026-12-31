import type { PreviewCopy } from './preview-copy'
import styles from './design-system-preview.module.css'

const COLOR_TOKENS = [
  ['--sara-color-bg-canvas', styles.colorCanvas],
  ['--sara-color-bg-surface', styles.colorSurface],
  ['--sara-color-bg-surface-subtle', styles.colorSurfaceSubtle],
  ['--sara-color-bg-inverse', styles.colorInverse],
  ['--sara-color-action-primary', styles.colorAction],
  ['--sara-color-selection-bg', styles.colorSelection],
  ['--sara-color-status-success-bg', styles.colorSuccess],
  ['--sara-color-status-warning-bg', styles.colorWarning],
  ['--sara-color-status-danger-bg', styles.colorDanger],
  ['--sara-color-status-info-bg', styles.colorInfo],
] as const

const TYPE_TOKENS = [
  ['--sara-text-display-*', styles.typeDisplay],
  ['--sara-text-page-title-*', styles.typePageTitle],
  ['--sara-text-section-title-*', styles.typeSectionTitle],
  ['--sara-text-subsection-title-*', styles.typeSubsectionTitle],
  ['--sara-text-body-*', styles.typeBody],
  ['--sara-text-body-small-*', styles.typeBodySmall],
  ['--sara-text-label-*', styles.typeLabel],
  ['--sara-text-metadata-*', styles.typeMetadata],
  ['--sara-text-eyebrow-*', styles.typeEyebrow],
  ['--sara-text-code-*', styles.typeCode],
  ['--sara-text-artifact-body-*', styles.typeArtifact],
] as const

const SPACING_TOKENS = [
  ['--sara-space-1', styles.space1],
  ['--sara-space-2', styles.space2],
  ['--sara-space-3', styles.space3],
  ['--sara-space-4', styles.space4],
  ['--sara-space-5', styles.space5],
  ['--sara-space-6', styles.space6],
  ['--sara-space-8', styles.space8],
  ['--sara-space-10', styles.space10],
  ['--sara-space-12', styles.space12],
  ['--sara-space-16', styles.space16],
  ['--sara-space-20', styles.space20],
  ['--sara-space-24', styles.space24],
] as const

const RADIUS_TOKENS = [
  ['--sara-radius-2xs', styles.radius2xs],
  ['--sara-radius-xs', styles.radiusXs],
  ['--sara-radius-sm', styles.radiusSm],
  ['--sara-radius-md', styles.radiusMd],
  ['--sara-radius-lg', styles.radiusLg],
  ['--sara-radius-xl', styles.radiusXl],
  ['--sara-radius-pill', styles.radiusPill],
] as const

const ELEVATION_TOKENS = [
  ['--sara-shadow-composer', styles.shadowComposer],
  ['--sara-shadow-popover', styles.shadowPopover],
  ['--sara-shadow-dialog', styles.shadowDialog],
] as const

const MOTION_TOKENS = [
  '--sara-motion-fast',
  '--sara-motion-enter',
  '--sara-motion-panel',
  '--sara-motion-spinner',
] as const

const Z_INDEX_TOKENS = [
  '--sara-z-base',
  '--sara-z-content',
  '--sara-z-sticky',
  '--sara-z-dropdown',
  '--sara-z-overlay',
  '--sara-z-dialog',
  '--sara-z-toast',
  '--sara-z-tooltip',
] as const

function Gallery({
  id,
  title,
  children,
}: {
  id: string
  title: string
  children: React.ReactNode
}) {
  return (
    <section className={styles.tokenGallery} aria-labelledby={id}>
      <h3 id={id}>{title}</h3>
      {children}
    </section>
  )
}

export function TokenGalleries({ copy }: { copy: PreviewCopy }) {
  return (
    <div className={styles.tokenGrid}>
      <Gallery id="tokens-colors" title={copy.colors}>
        <ul className={styles.swatchGrid}>
          {COLOR_TOKENS.map(([token, swatchClass]) => (
            <li key={token}>
              <span className={`${styles.colorSwatch} ${swatchClass}`} aria-hidden="true" />
              <code>{token}</code>
            </li>
          ))}
        </ul>
      </Gallery>

      <Gallery id="tokens-typography" title={copy.typography}>
        <ul className={styles.typeList}>
          {TYPE_TOKENS.map(([token, typeClass]) => (
            <li key={token} className={typeClass}>
              <span>SARA Aa 0123</span>
              <code>{token}</code>
            </li>
          ))}
        </ul>
      </Gallery>

      <Gallery id="tokens-spacing" title={copy.spacing}>
        <ul className={styles.metricList}>
          {SPACING_TOKENS.map(([token, spaceClass]) => (
            <li key={token}>
              <code>{token}</code>
              <span className={`${styles.spaceBar} ${spaceClass}`} aria-hidden="true" />
            </li>
          ))}
        </ul>
      </Gallery>

      <Gallery id="tokens-radii" title={copy.radii}>
        <ul className={styles.tileList}>
          {RADIUS_TOKENS.map(([token, radiusClass]) => (
            <li key={token} className={radiusClass}>
              <code>{token}</code>
            </li>
          ))}
        </ul>
      </Gallery>

      <Gallery id="tokens-elevation" title={copy.elevation}>
        <ul className={styles.tileList}>
          {ELEVATION_TOKENS.map(([token, shadowClass]) => (
            <li key={token} className={shadowClass}>
              <code>{token}</code>
            </li>
          ))}
        </ul>
      </Gallery>

      <Gallery id="tokens-motion" title={copy.motion}>
        <ul className={styles.tokenNameList}>
          {MOTION_TOKENS.map((token) => (
            <li key={token}>
              <span className={styles.motionMarker} aria-hidden="true" />
              <code>{token}</code>
            </li>
          ))}
        </ul>
      </Gallery>

      <Gallery id="tokens-z-index" title={copy.zIndex}>
        <ol className={styles.tokenNameList}>
          {Z_INDEX_TOKENS.map((token) => (
            <li key={token}>
              <code>{token}</code>
            </li>
          ))}
        </ol>
      </Gallery>
    </div>
  )
}
