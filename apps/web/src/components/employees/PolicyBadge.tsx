/**
 * PolicyBadge Component
 *
 * Normalizes policy display across the application
 * Ensures consistent policy labeling in all views
 *
 * Rules:
 * - If policy_id is null: Show "Default Policy (implicit)" with neutral badge
 * - If policy_id is set: Show policy name with neutral badge
 * - If policy_id exists but policy not found: Show "Policy missing" with warning badge
 */

import { Badge } from '@/design-system'

interface PolicyBadgeProps {
  policy?: { name: string } | null
  policy_id: string | null
}

/**
 * Render function for policy badge
 * Use this everywhere policy status is displayed to ensure consistency
 */
export function renderPolicyBadge(policy?: { name: string } | null, policy_id?: string | null) {
  // Case 1: Broken reference - policy_id exists but policy not found
  if (policy_id && !policy) {
    return (
      <Badge
        size="xs"
        tone="warning"
        title="Referenced policy not found. Please assign a valid policy."
      >
        Policy missing
      </Badge>
    )
  }

  // Case 2: Default/implicit policy - no policy_id and no policy
  if (!policy_id && !policy) {
    return (
      <Badge
        size="xs"
        icon="entity.policy"
        title="No explicit policy assigned. Default Policy applies."
      >
        Default Policy (implicit)
      </Badge>
    )
  }

  // Case 3: Explicit policy assigned
  return (
    <Badge size="xs" tone="success" title="Policy controls tools + data scope + limits">
      {policy?.name || 'Unknown'}
    </Badge>
  )
}

/**
 * Simpler version without tooltip for use in tight spaces
 */
export function renderPolicyBadgeSimple(
  policy?: { name: string } | null,
  policy_id?: string | null
) {
  if (policy_id && !policy) {
    return <span className="font-medium text-sara-color-status-warning-text">Policy missing</span>
  }

  if (!policy_id && !policy) {
    return <span className="font-medium">Default Policy (implicit)</span>
  }

  return <span className="font-medium">{policy?.name || 'Unknown'}</span>
}
