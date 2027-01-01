/** Public design-system API. Provider implementations and preview helpers stay on private paths. */
export { SaraIcon, iconSizeTokens } from './icons'
export type { IconName, IconNamespace, IconSize, SaraIconProps } from './icons'
export type {
  BasePrimitiveProps,
  InteractiveStateProps,
  PrimitiveSize,
  PrimitiveTone,
  PrimitiveVariant,
} from './primitives/_contract'
export { cn, useAccessibleName } from './utilities'
export type { AccessibleNameResolver, UseAccessibleNameOptions } from './utilities'

// 3A — form and input primitives
export { Button, buttonVariants } from './primitives/Button'
export type { ButtonProps } from './primitives/Button'
export { InfoButton } from './primitives/InfoButton'
export type { InfoButtonProps } from './primitives/InfoButton'
export { Input, inputVariants } from './primitives/Input'
export type { InputProps } from './primitives/Input'
export { Textarea, textareaVariants } from './primitives/Textarea'
export type { TextareaProps } from './primitives/Textarea'
export { Label } from './primitives/Label'
export type { LabelProps } from './primitives/Label'
export { Field } from './primitives/Field'
export type { FieldControlProps, FieldProps } from './primitives/Field'
export { Checkbox } from './primitives/Checkbox'
export type { CheckboxProps, CheckboxSize } from './primitives/Checkbox'
export { RadioGroup, RadioGroupItem } from './primitives/RadioGroup'
export type { RadioGroupItemProps, RadioGroupProps } from './primitives/RadioGroup'
export { Switch } from './primitives/Switch'
export type { SwitchProps } from './primitives/Switch'

// 3B — overlay and dialogue primitives
export {
  Dialog,
  DialogClose,
  DialogContent,
  DialogFooter,
  DialogOverlay,
  DialogTrigger,
} from './primitives/Dialog'
export type { DialogContentProps, DialogFooterProps } from './primitives/Dialog'
export { AlertDialog, AlertDialogContent, AlertDialogTrigger } from './primitives/AlertDialog'
export type { AlertDialogContentProps } from './primitives/AlertDialog'
export { Sheet, SheetClose, SheetContent, SheetFooter, SheetTrigger } from './primitives/Sheet'
export type { SheetContentProps, SheetFooterProps, SheetSide } from './primitives/Sheet'
export {
  Popover,
  PopoverAnchor,
  PopoverArrow,
  PopoverClose,
  PopoverContent,
  PopoverTrigger,
} from './primitives/Popover'
export type { PopoverContentProps, PopoverWidth } from './primitives/Popover'
export {
  Tooltip,
  TooltipArrow,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from './primitives/Tooltip'
export type { TooltipContentProps } from './primitives/Tooltip'
export {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuPortal,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from './primitives/DropdownMenu'
export type {
  DropdownMenuContentProps,
  DropdownMenuDensity,
  DropdownMenuItemProps,
  DropdownMenuSubContentProps,
  DropdownMenuWidth,
} from './primitives/DropdownMenu'

// 3C — data-display primitives
export { Badge, StatusBadge, badgeVariants } from './primitives/Badge'
export type { BadgeProps, StatusBadgeProps } from './primitives/Badge'
export { Card, cardVariants } from './primitives/Card'
export type { CardProps } from './primitives/Card'
export {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from './primitives/Table'
export type {
  TableBodyProps,
  TableCaptionProps,
  TableHeadProps,
  TableProps,
  TableRowProps,
} from './primitives/Table'
export { TableGroup } from './primitives/Table'
export type { TableGroupProps } from './primitives/Table'
export { EmptyState } from './primitives/EmptyState'
export type { EmptyStateKind, EmptyStateProps } from './primitives/EmptyState'
export { Skeleton, skeletonVariants } from './primitives/Skeleton'
export type { SkeletonProps } from './primitives/Skeleton'
export { Progress, progressVariants } from './primitives/Progress'
export type { ProgressProps } from './primitives/Progress'
export { Stepper } from './primitives/Stepper'
export type { StepperProps, StepperStep, StepperStepState } from './primitives/Stepper'
export { SaraLogo } from './primitives/SaraLogo'
export type { SaraLogoProps } from './primitives/SaraLogo'
export { Avatar, avatarVariants } from './primitives/Avatar'
export type { AvatarProps } from './primitives/Avatar'
export { Separator } from './primitives/Separator'
export type { SeparatorProps } from './primitives/Separator'

// 3D — navigation and selection primitives
export { Tabs, TabsContent, TabsList, TabsTrigger, tabTriggerVariants } from './primitives/Tabs'
export type {
  TabsContentProps,
  TabsListProps,
  TabsProps,
  TabsTriggerProps,
} from './primitives/Tabs'
export {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectScrollDownButton,
  SelectScrollUpButton,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
  selectTriggerVariants,
} from './primitives/Select'
export type { SelectContentProps, SelectProps, SelectTriggerProps } from './primitives/Select'
export { Combobox } from './primitives/Combobox'
export type { ComboboxOption, ComboboxProps } from './primitives/Combobox'
export { ChipCombobox } from './primitives/ChipCombobox'
export type { ChipComboboxChip, ChipComboboxOption, ChipComboboxProps } from './primitives/ChipCombobox'
export { Multiselect, MultiselectList } from './primitives/Multiselect'
export type { MultiselectListProps, MultiselectOption, MultiselectProps } from './primitives/Multiselect'
export {
  COMMAND_SHORTCUT,
  Command,
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
  CommandShortcut,
  useCommandShortcut,
} from './primitives/Command'
export type { CommandDensity, CommandDialogProps, CommandProps, CommandShortcutBinding } from './primitives/Command'
export {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from './primitives/Accordion'
export type {
  AccordionContentProps,
  AccordionItemProps,
  AccordionProps,
  AccordionTriggerProps,
  AccordionVariant,
} from './primitives/Accordion'
export { ScrollArea, ScrollAreaScrollbar } from './primitives/ScrollArea'
export type {
  ScrollAreaOrientation,
  ScrollAreaProps,
  ScrollAreaScrollbarProps,
} from './primitives/ScrollArea'

// 5A — application frame and route layouts
export { AppFrame } from './layout/AppFrame'
export type { AppFrameNavigationMode, AppFrameProps } from './layout/AppFrame'
export { DOCUMENT_LAYOUT_TYPE, DocumentLayout } from './layout/DocumentLayout'
export type { DocumentLayoutProps } from './layout/DocumentLayout'
export { WORKSPACE_LAYOUT_TYPE, WorkspaceLayout } from './layout/WorkspaceLayout'
export type { WorkspaceLayoutProps } from './layout/WorkspaceLayout'
export { SPLIT_LAYOUT_TYPE, SplitLayout } from './layout/SplitLayout'
export type { SplitLayoutProps } from './layout/SplitLayout'
export { CANVAS_LAYOUT_TYPE, CanvasLayout } from './layout/CanvasLayout'
export type { CanvasLayoutProps } from './layout/CanvasLayout'

// 5B — global and mobile navigation
export {
  GLOBAL_NAVIGATION_CONTEXT_SCOPES,
  GlobalNavigation,
  MODULE_AREA_MAP,
  NAVIGATION_AREAS,
  PALETTE_ONLY_MODULES,
  SIDEBAR_EXCLUDED_MODULES,
  resolveNavigationArea,
  sectionForArea,
} from './layout/GlobalNavigation'
export type {
  GlobalNavigationContextCopy,
  GlobalNavigationContextItem,
  GlobalNavigationContextPendingItem,
  GlobalNavigationContextRowActions,
  GlobalNavigationContextScope,
  GlobalNavigationContextSearch,
  GlobalNavigationCopy,
  GlobalNavigationProps,
  GlobalNavigationWorkspace,
  NavigationArea,
  NavigationModuleKey,
} from './layout/GlobalNavigation'
export { TOP_HEADER_ACTION_SLOT, TOP_HEADER_EDIT_SLOT, HeaderIconButton, TopHeader } from './layout/TopHeader'
export type {
  HeaderIconButtonProps,
  TopHeaderActivity,
  TopHeaderCopy,
  TopHeaderMeeting,
  TopHeaderProps,
} from './layout/TopHeader'
export {
  MOBILE_AREA_ORDER,
  MOBILE_BAR_ACTION_SLOT,
  MOBILE_BAR_COUNT_SLOT,
  MobileBarCount,
  MOBILE_BAR_TITLE_SLOT,
  MobileBarTitleSwitcher,
  MOBILE_BAR_LEADING_SLOT,
  MOBILE_BAR_EDIT_SLOT,
  MOBILE_BAR_SUBTITLE_SLOT,
  MobileBar,
  MobileNavigation,
} from './layout/MobileNavigation'
export type {
  MobileBarCopy,
  MobileBarProps,
  MobileNavigationCopy,
  MobileNavigationProps,
} from './layout/MobileNavigation'
export { DrawerHeader, MobileDrawer, MobileDrawerCoordinator } from './patterns/MobileDrawer'
export type { MobileDrawerProps } from './patterns/MobileDrawer'
export { MobileSelectSheet, matchesMobileSelectQuery } from './patterns/MobileSelectSheet'
export type {
  MobileSelectSheetAction,
  MobileSelectSheetGroup,
  MobileSelectSheetOption,
  MobileSelectSheetProps,
} from './patterns/MobileSelectSheet'

// Patterns — composed blocks (Today v5)
export {
  ComposerBar,
  DayTimeline,
  ItemCard,
  MiniBars,
  PhoneFooter,
  DrawerHandle,
  useDrawerSnap,
  InputDock,
  createInputDock,
  useInputDock,
  useInputDockAway,
  OverlapChart,
  PanelCard,
  SectionHeading,
  SideRail,
} from './patterns'
export type {
  ComposerBarProps,
  DayTimelineEvent,
  DayTimelineFreeSlot,
  DayTimelineProps,
  ItemCardProps,
  MiniBarsProps,
  MiniBarsRow,
  PhoneFooterEntry,
  PhoneFooterLabels,
  PhoneFooterProps,
  DrawerHandleProps,
  DrawerPoint,
  DrawerSnap,
  InputDockController,
  InputDockProps,
  InputDockRest,
  OverlapChartBar,
  OverlapChartProps,
  PanelCardProps,
  SideRailProps,
  SectionHeadingProps,
} from './patterns'

// canon-a
export {
  Toast,
  ToastAction,
  ToastClose,
  ToastDescription,
  ToastProvider,
  ToastTitle,
  ToastViewport,
  Toaster,
  toast,
  useToast,
  createToastQueueState,
  DEFAULT_TOAST_DURATION,
  DEFAULT_TOAST_LIMIT,
  dismissToast,
  enqueueToast,
  useToastQueue,
} from './primitives/Toast'
export type {
  ToastActionElement,
  ToastKind,
  ToastProps,
  ToastQueueItem,
  ToastQueueState,
  ToastVariant,
  ToasterToast,
} from './primitives/Toast'
export { Alert, AlertDescription, AlertTitle } from './primitives/Alert'
export type { AlertProps, AlertTone } from './primitives/Alert'

// canon-a
export { TableFooter, TableSortButton } from './primitives/Table'
export type { TableSortButtonProps } from './primitives/Table'
export { Slider } from './primitives/Slider'
export type { SliderProps } from './primitives/Slider'

// canon-b
export { SegmentedControl } from './primitives/SegmentedControl'
export type {
  SegmentedControlOption,
  SegmentedControlProps,
  SegmentedControlSemantics,
  SegmentedControlSize,
} from './primitives/SegmentedControl'
export { SearchField } from './primitives/SearchField'
export type { SearchFieldProps } from './primitives/SearchField'
export { StateNotice, STATE_NOTICE_KINDS } from './patterns'
export type { StateNoticeAction, StateNoticeKind, StateNoticeProps } from './patterns'

// canon-c
export { AuthFrame } from './patterns/AuthFrame'
export type { AuthFrameProps } from './patterns/AuthFrame'
export { PageHeader } from './patterns/PageHeader'
export type { PageHeaderProps } from './patterns/PageHeader'

export { ProcessPromptSettingsFields } from './patterns/ProcessPromptSettingsFields'
export type { ProcessPromptSettingsFieldsProps } from './patterns/ProcessPromptSettingsFields'

export { InfoPopover } from './patterns/InfoPopover'
export type { InfoPopoverProps } from './patterns/InfoPopover'
export { TestMarkerInfo } from './patterns/TestMarkerInfo'
export type { TestMarkerInfoProps } from './patterns/TestMarkerInfo'

// canon-g
export { SideDrawer, SIDE_DRAWER_WIDTH_VAR, defaultSideDrawerStops } from './patterns'
export type {
  SideDrawerMode,
  SideDrawerProps,
  SideDrawerResolvedMode,
  SideDrawerStop,
} from './patterns'
// canon-h
export { FilePicker } from './patterns/FilePicker'
export type {
  FilePickerFilter,
  FilePickerItem,
  FilePickerLabels,
  FilePickerLayout,
  FilePickerProps,
  FilePickerSection,
} from './patterns/FilePicker'
// canon-i
export { RichTextToolbar } from './patterns/RichTextToolbar'
export type {
  RichTextBlock,
  RichTextCommand,
  RichTextDensity,
  RichTextFeatures,
  RichTextMoreCommand,
  RichTextToolbarCopy,
  RichTextToolbarProps,
  RichTextToolbarState,
} from './patterns/RichTextToolbar'

// canon-j: moved from features/tasks (decided 2026-12-04)
export { PendingSlot } from './patterns/PendingSlot'
export type { PendingSlotProps } from './patterns/PendingSlot'
export { StackedBar, StackedBarSwatch } from './patterns/StackedBar'
export type { StackedBarProps, StackedBarSegment, StackedBarTone } from './patterns/StackedBar'
export { ChoiceList } from './patterns/ChoiceList'
export type { ChoiceListOption, ChoiceListProps } from './patterns/ChoiceList'

// canon-k: one canonical design (10.21, 2026-12-25)
export { StatTile } from './patterns/StatTile'
export type { StatTileProps } from './patterns/StatTile'
export { CodeBlock } from './patterns/CodeBlock'
export type { CodeBlockProps } from './patterns/CodeBlock'
export { proseTable, proseTableContentClass } from './patterns/ProseTable'
export { PreviewList, PreviewRow, PreviewRowMark } from './patterns/PreviewRow'
export type { PreviewListProps, PreviewRowMarkProps, PreviewRowProps } from './patterns/PreviewRow'
export { ListRow } from './patterns/ListRow'
export type { ListRowProps } from './patterns/ListRow'
export { Spinner } from './primitives/Spinner'
export type { SpinnerProps } from './primitives/Spinner'
export { ListRail, ListRailGroup, ListRailHint, ListRailItem } from './patterns/ListRail'
export type { ListRailGroupProps, ListRailItemProps, ListRailProps } from './patterns/ListRail'
export { TabNav } from './patterns/TabNav'
export type { TabNavItem, TabNavProps } from './patterns/TabNav'
export { PhoneFooterAction } from './patterns/PhoneFooterAction'
export type { PhoneFooterActionProps } from './patterns/PhoneFooterAction'
export { ActionRow, ActionRowList } from './patterns/ActionRow'
export type { ActionRowProps } from './patterns/ActionRow'
export { FloatingAction } from './patterns/FloatingAction'
export type { FloatingActionProps } from './patterns/FloatingAction'
export { StatusDot } from './primitives/StatusDot'
export type { StatusDotProps } from './primitives/StatusDot'
export { ColorSwatch, LABEL_COLORS } from './primitives/ColorSwatch'
export type { ColorSwatchProps, LabelColor } from './primitives/ColorSwatch'
export { FilterMenu, FilterMenuGroup, FilterMenuSection } from './patterns/FilterMenu'
export type {
  FilterMenuGroupProps,
  FilterMenuOption,
  FilterMenuProps,
  FilterMenuSearch,
  FilterMenuSectionProps,
} from './patterns/FilterMenu'
export { SortMenu } from './patterns/SortMenu'
export type { SortDirection, SortMenuOption, SortMenuProps, SortMenuSection } from './patterns/SortMenu'
export { OptionSelect } from './primitives/Select'
export type { OptionSelectOption, OptionSelectProps } from './primitives/Select'
export { EditableValue } from './primitives/EditableValue'
export type { EditableValueProps } from './primitives/EditableValue'
export { ColorChoice } from './primitives/ColorChoice'
export type { ColorChoiceOption, ColorChoiceProps } from './primitives/ColorChoice'
// The pictures of an entry and their full screen viewer (chat, owner 3A, 2026-12-30)
export { ImageRows, ImageViewer } from './patterns/ImageGallery'
export type {
  ImageRowsImage,
  ImageRowsProps,
  ImageViewerImage,
  ImageViewerLabels,
  ImageViewerProps,
} from './patterns/ImageGallery'
