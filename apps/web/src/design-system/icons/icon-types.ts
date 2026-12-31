import type { actionIconRegistry } from './icon-registry.actions'
import type { entityIconRegistry } from './icon-registry.entities'
import type { editorIconRegistry } from './icon-registry.editor'
import type { fieldIconRegistry } from './icon-registry.fields'
import type { navigationIconRegistry } from './icon-registry.navigation'
import type { statusIconRegistry } from './icon-registry.status'

export type IconNamespace = 'entity' | 'action' | 'status' | 'navigation' | 'field' | 'editor'

export type IconName =
  | keyof typeof entityIconRegistry
  | keyof typeof actionIconRegistry
  | keyof typeof statusIconRegistry
  | keyof typeof navigationIconRegistry
  | keyof typeof fieldIconRegistry
  | keyof typeof editorIconRegistry

export type IconSize = 'xs' | 'sm' | 'md' | 'lg' | 'toolbar' | 'xl'

interface SaraIconBaseProps {
  name: IconName
  size?: IconSize
  className?: string
  filled?: boolean
}

interface LabeledIconProps {
  /** Accessible name for a meaningful standalone icon. */
  label: string
  decorative?: never
}

interface DecorativeIconProps {
  /** Removes the icon from the accessibility tree. */
  decorative: true
  label?: never
}

interface UnlabeledIconProps {
  /** Unresolved accessibility state; development builds warn until intent is explicit. */
  label?: never
  decorative?: false | undefined
}

export type SaraIconProps = SaraIconBaseProps &
  (LabeledIconProps | DecorativeIconProps | UnlabeledIconProps)
