import { SaraLogo } from './index'

export function SaraLogoPreview() {
  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 'var(--sara-space-4)',
        flexWrap: 'wrap',
      }}
    >
      {(['xs', 'sm', 'md', 'lg', 'xl'] as const).map((size) => (
        <SaraLogo key={size} size={size} decorative />
      ))}
    </div>
  )
}
