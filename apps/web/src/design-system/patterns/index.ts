export { ComposerBar } from './ComposerBar'
export type { ComposerBarProps } from './ComposerBar'
export { DayTimeline } from './DayTimeline'
export type { DayTimelineEvent, DayTimelineFreeSlot, DayTimelineProps } from './DayTimeline'
export { ItemCard } from './ItemCard'
export type { ItemCardProps } from './ItemCard'
export { MiniBars } from './MiniBars'
export type { MiniBarsProps, MiniBarsRow } from './MiniBars'
export { PhoneFooter } from './PhoneFooter'
export type {
  PhoneFooterEntry,
  PhoneFooterLabels,
  PhoneFooterProps,
} from './PhoneFooter'
export { OverlapChart } from './OverlapChart'
export type { OverlapChartBar, OverlapChartProps } from './OverlapChart'
export { PanelCard } from './PanelCard'
export type { PanelCardProps } from './PanelCard'
export { SectionHeading } from './SectionHeading'
export type { SectionHeadingProps } from './SectionHeading'
export { SideRail } from './SideRail'
export type { SideRailProps } from './SideRail'
export { InputDock, createInputDock, useInputDock, useInputDockAway } from './InputDock'
export type { InputDockController, InputDockProps, InputDockRest } from './InputDock'
export { DrawerHandle, DRAWER_POINTS, useDrawerSnap } from './DrawerHandle'
export type { DrawerHandleProps, DrawerPoint, DrawerSnap, UseDrawerSnapOptions } from './DrawerHandle'

// canon-b
export { StateNotice, STATE_NOTICE_KINDS } from './StateNotice'
export type { StateNoticeAction, StateNoticeKind, StateNoticeProps } from './StateNotice'

// canon-c
export { PageHeader } from './PageHeader'
export type { PageHeaderProps } from './PageHeader'

export { ProcessPromptSettingsFields } from './ProcessPromptSettingsFields'
export type { ProcessPromptSettingsFieldsProps } from './ProcessPromptSettingsFields'

export { InfoPopover } from './InfoPopover'
export type { InfoPopoverProps } from './InfoPopover'
export { TestMarkerInfo } from './TestMarkerInfo'
export type { TestMarkerInfoProps } from './TestMarkerInfo'

// canon-g
export { SideDrawer, SIDE_DRAWER_WIDTH_VAR, defaultSideDrawerStops } from './SideDrawer'
export type {
  SideDrawerMode,
  SideDrawerProps,
  SideDrawerResolvedMode,
  SideDrawerStop,
} from './SideDrawer'
// canon-h
export { FilePicker } from './FilePicker'
export type {
  FilePickerFilter,
  FilePickerItem,
  FilePickerLabels,
  FilePickerLayout,
  FilePickerProps,
  FilePickerSection,
} from './FilePicker'
// canon-i
export { RichTextToolbar } from './RichTextToolbar'
export type {
  RichTextBlock,
  RichTextCommand,
  RichTextDensity,
  RichTextFeatures,
  RichTextMoreCommand,
  RichTextToolbarCopy,
  RichTextToolbarProps,
  RichTextToolbarState,
} from './RichTextToolbar'
// canon-j: moved from features/tasks (decided 2026-12-04)
export { PendingSlot } from './PendingSlot'
export type { PendingSlotProps } from './PendingSlot'
export { ChoiceList } from './ChoiceList'
export type { ChoiceListOption, ChoiceListProps } from './ChoiceList'
export { StackedBar, StackedBarSwatch } from './StackedBar'
export type { StackedBarProps, StackedBarSegment, StackedBarTone } from './StackedBar'
// canon-k: one canonical design (10.21, 2026-12-25)
export { StatTile } from './StatTile'
export type { StatTileProps } from './StatTile'
export { CodeBlock } from './CodeBlock'
export type { CodeBlockProps } from './CodeBlock'
export { proseTable, proseTableContentClass } from './ProseTable'
export { PreviewList, PreviewRow, PreviewRowMark } from './PreviewRow'
export type { PreviewListProps, PreviewRowMarkProps, PreviewRowProps } from './PreviewRow'
export { ListRow } from './ListRow'
export type { ListRowProps } from './ListRow'
export { ListRail, ListRailGroup, ListRailHint, ListRailItem } from './ListRail'
export type { ListRailGroupProps, ListRailItemProps, ListRailProps } from './ListRail'
export { TabNav } from './TabNav'
export type { TabNavItem, TabNavProps } from './TabNav'
export { PhoneFooterAction } from './PhoneFooterAction'
export type { PhoneFooterActionProps } from './PhoneFooterAction'
export { ActionRow, ActionRowList } from './ActionRow'
export type { ActionRowProps } from './ActionRow'
export { FloatingAction } from './FloatingAction'
export type { FloatingActionProps } from './FloatingAction'
export { FilterMenu, FilterMenuGroup, FilterMenuSection } from './FilterMenu'
export type {
  FilterMenuGroupProps,
  FilterMenuOption,
  FilterMenuProps,
  FilterMenuSearch,
  FilterMenuSectionProps,
} from './FilterMenu'
export { SortMenu } from './SortMenu'
export type { SortDirection, SortMenuOption, SortMenuProps, SortMenuSection } from './SortMenu'
// The pictures of an entry and their full screen viewer (chat, owner 3A, 2026-12-30)
export { ImageRows, ImageViewer } from './ImageGallery'
export type { ImageRowsImage, ImageRowsProps, ImageViewerImage, ImageViewerLabels, ImageViewerProps } from './ImageGallery'
