import { DesignSystemPreview } from './preview-shell'

/**
 * Direct-URL-only internal design-system preview.
 *
 * The route renders standalone (listed in RootExperienceBoundary's standalone paths): no
 * route-local auth boundary, navigation entry, registry entry, customer data, or network request.
 */
export default function DesignSystemPage() {
  return <DesignSystemPreview />
}
