import type { IconName, SaraIconProps } from './icon-types'

const validIconName: IconName = 'entity.contact'
const validKnowledgeIconName: IconName = 'navigation.knowledge'
const validToggleSidebarIconName: IconName = 'action.toggleSidebar'
const validSwitchWorkspaceIconName: IconName = 'action.switchWorkspace'
const validToggleQuietIconName: IconName = 'action.toggleQuiet'
const validShowContextIconName: IconName = 'action.showContext'
const validHideContextIconName: IconName = 'action.hideContext'
const validBranchIconName: IconName = 'action.branch'
const validLabeledIcon: SaraIconProps = { name: validIconName, label: 'Contact' }
const validKnowledgeIcon: SaraIconProps = {
  name: validKnowledgeIconName,
  label: 'Knowledge',
}
const validDecorativeIcon: SaraIconProps = { name: 'status.success', decorative: true }

// @ts-expect-error Semantic names are the exact registry-key union.
const invalidIconName: IconName = 'entity.missing'

// @ts-expect-error Accessible labels and decorative state are mutually exclusive.
const invalidAccessibility: SaraIconProps = {
  name: 'entity.contact',
  label: 'Contact',
  decorative: true,
}

void [
  validLabeledIcon,
  validKnowledgeIcon,
  validToggleSidebarIconName,
  validSwitchWorkspaceIconName,
  validToggleQuietIconName,
  validShowContextIconName,
  validHideContextIconName,
  validBranchIconName,
  validDecorativeIcon,
  invalidIconName,
  invalidAccessibility,
]
