/**
 * These five registry files are the complete blast radius of an icon-vendor change.
 * Product code must never import `lucide-react` directly.
 */
import {
  Activity,
  ArrowLeft,
  ArrowRight,
  Bell,
  BookOpen,
  Brain,
  Building,
  CalendarDays,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  ChevronsDownUp,
  ChevronsUpDown,
  Cpu,
  createLucideIcon,
  ExternalLink,
  FileText,
  FolderKanban,
  Gavel,
  HardDrive,
  HelpCircle,
  History,
  Home,
  Inbox,
  LayoutGrid,
  Lightbulb,
  List,
  ListChecks,
  Mail,
  Menu,
  MessageSquare,
  MoreHorizontal,
  Notebook,
  Paperclip,
  Puzzle,
  Settings,
  ShieldCheck,
  SquareKanban,
  type LucideIcon,
  User,
  Users,
  Workflow,
  BarChart3,
  Gauge,
  LayoutDashboard,
  Radar,
} from 'lucide-react'

// Four circles in a two by two grid: the phone footer's menu button on Today (decided 2026-11-12). The vendor set has
// no such glyph, so it is drawn here in the same 24 px, 2 px stroke geometry as the lucide icons.
const LayoutGridCircles = createLucideIcon('LayoutGridCircles', [
  ['circle', { cx: '7', cy: '7', r: '3', key: 'tl' }],
  ['circle', { cx: '17', cy: '7', r: '3', key: 'tr' }],
  ['circle', { cx: '7', cy: '17', r: '3', key: 'bl' }],
  ['circle', { cx: '17', cy: '17', r: '3', key: 'br' }],
])

// A timeline: three shifted bars on a vertical axis. The vendor's GanttChart has no axis and reads like the list glyph
// beside it in a view switch, so the earlier drawing of /work is kept here.
const TimelineAxis = createLucideIcon('TimelineAxis', [
  ['path', { d: 'M8 6h10', key: 'top' }],
  ['path', { d: 'M6 12h9', key: 'middle' }],
  ['path', { d: 'M11 18h7', key: 'bottom' }],
  ['path', { d: 'M3 3v18', key: 'axis' }],
])

export const navigationIconRegistry = {
  'navigation.start': Home,
  'navigation.tasks': ListChecks,
  // The nav's boards/views destination ("Ansichten"). It shared `navigation.tasks`'s glyph with
  // "Arbeit" until the owner asked for the two to look different; `navigation.tasks` keeps
  // meaning Work everywhere else (the mobile tab bar's Work area, the sidebar's Work row).
  'navigation.views': SquareKanban,
  'navigation.chat': MessageSquare,
  'navigation.calendar': CalendarDays,
  'navigation.email': Mail,
  'navigation.contacts': Users,
  // The shared knowledge semantic: the AI/embedding "Semantisches Gedächtnis" settings panel and
  // a contact's knowledge dossier tab both render this glyph and must keep meaning Brain.
  'navigation.knowledge': Brain,
  // The sidebar's own Notes destination ("Notizen"). It used to borrow `navigation.knowledge`'s
  // Brain glyph; this semantic lets Notes change its icon without touching the AI-memory meaning
  // the Brain glyph carries everywhere else.
  'navigation.notes': Notebook,
  'navigation.companies': Building,
  'navigation.settings': Settings,
  'navigation.notifications': Bell,
  'navigation.help': HelpCircle,
  'navigation.approvals': ShieldCheck,
  'navigation.inbox': Inbox,
  'navigation.initiatives': FolderKanban,
  'navigation.proposals': FileText,
  'navigation.feed': ListChecks,
  'navigation.learnings': Lightbulb,
  'navigation.runtime': Cpu,
  'navigation.behaviors': Workflow,
  'navigation.timeline': History,
  // The Activity Overview module (/operations/activity-overview): measured activity, not the
  // chronological Timeline above.
  'navigation.activity': Activity,
  // The mobile chat surface's history drawer. It shares the Timeline glyph on purpose: Lucide
  // 0.344.0 has exactly one clock-with-arrow (`history`), and both names mean "what happened
  // before". They stay two semantics rather than one so the drawer can be re-drawn without
  // touching the Timeline module, which is the point of naming a semantic rather than a glyph.
  'navigation.history': History,
  'navigation.forum': Brain,
  'navigation.media': HardDrive,
  'navigation.files': Paperclip,
  // An installed plugin's own main-navigation entry: one generic glyph for every plugin, since a
  // plugin manifest's icon key is not a product icon semantic.
  'navigation.plugin': Puzzle,
  'navigation.profile': User,
  'navigation.more': MoreHorizontal,
  // The sidebar's More row is a disclosure, so the two names are the two states of that group
  // rather than two commands. The installed lucide-react is 0.344.0, which has no `list-chevrons-*`
  // variant; `chevrons-down-up` / `chevrons-up-down` are the vendor's stacked-chevron pair.
  'navigation.moreClosed': ChevronsDownUp,
  'navigation.moreOpen': ChevronsUpDown,
  // The mobile tab bar's fifth tab opens the shell's sheet, so the name now draws the burger it
  // promises instead of the placeholder dot it inherited from the icon sweep.
  'navigation.menu': Menu,
  // The phone footer's menu button on every page.
  'navigation.layoutGridCircles': LayoutGridCircles,
  // The phone footer's list of recent items.
  'navigation.list': List,
  'navigation.back': ArrowLeft,
  // Disclosure chevrons of the phone footer menu: "more" goes on, "back" returns, the role list opens upwards.
  'navigation.chevronLeft': ChevronLeft,
  'navigation.chevronRight': ChevronRight,
  'navigation.chevronUp': ChevronUp,
  'navigation.forward': ArrowRight,
  'navigation.external': ExternalLink,
  // Boards v7 (2026-12-03). The board's timeline layout (`navigation.timeline` already means the History
  // module), the project overview tab, the project's decisions and its knowledge pages. `navigation.knowledge`
  // keeps meaning Brain (AI memory), so the pages of a knowledge base get their own semantic.
  'navigation.gantt': TimelineAxis,
  'navigation.overview': LayoutGrid,
  'navigation.decisions': Gavel,
  'navigation.knowledgeBase': BookOpen,
  // One canonical design (10.21, 2026-12-25): semantics for the glyphs product code imported from the vendor.
  'navigation.dashboard': LayoutDashboard,
  'navigation.analytics': BarChart3,
  'navigation.monitoring': Radar,
  'navigation.performance': Gauge,
} as const satisfies Record<`navigation.${string}`, LucideIcon>
