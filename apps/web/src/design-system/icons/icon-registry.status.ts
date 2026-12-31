/**
 * These five registry files are the complete blast radius of an icon-vendor change.
 * Product code must never import `lucide-react` directly.
 */
import {
  Activity,
  AlertCircle,
  AlertOctagon,
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  AtSign,
  CheckCircle2,
  Clock,
  FilePen,
  Hand,
  Info,
  ListChecks,
  Loader2,
  MessageSquareOff,
  Monitor,
  Moon,
  Pause,
  Repeat,
  Sun,
  XCircle,
  createLucideIcon,
  type LucideIcon,
  CircleDashed,
  FileCheck2,
  FileWarning,
  MailOpen,
  ShieldAlert,
  WifiOff,
} from 'lucide-react'

// Importance (SARA assessment): lucide "weight" plus a small tilde mark. Not a stock lucide icon, so built once here with the vendor factory.
const ImportanceWeightTilde = createLucideIcon('WeightTilde', [
  ['circle', { cx: '12', cy: '5', r: '3', key: 'imp-head' }],
  [
    'path',
    {
      d: 'M6.5 8a2 2 0 0 0-1.905 1.46L2.1 18.5A2 2 0 0 0 4 21h16a2 2 0 0 0 1.925-2.54L19.4 9.5A2 2 0 0 0 17.48 8Z',
      key: 'imp-body',
    },
  ],
  ['path', { d: 'M8.5 15c1-1.6 2.3-1.6 3.5 0s2.5 1.6 3.5 0', key: 'imp-tilde' }],
])

// Urgency (SARA assessment): clock with exclamation.
const UrgencyClockAlert = createLucideIcon('ClockAlert', [
  ['path', { d: 'M12 6v6l4 2', key: 'urg-hands' }],
  ['path', { d: 'M20 12v5', key: 'urg-bar' }],
  ['path', { d: 'M20 21h.01', key: 'urg-dot' }],
  ['path', { d: 'M21.25 8.2A10 10 0 1 0 16 21.16', key: 'urg-ring' }],
])

export const statusIconRegistry = {
  'status.success': CheckCircle2,
  'status.warning': AlertTriangle,
  'status.danger': AlertOctagon,
  // Round exclamation used by the live error toast (look must not change when the toast moved here).
  'status.error': AlertCircle,
  'status.info': Info,
  'status.pending': Clock,
  'status.running': Loader2,
  'status.blocked': Hand,
  'status.paused': Pause,
  'status.themeLight': Sun,
  'status.themeSystem': Monitor,
  'status.themeDark': Moon,
  'status.completed': CheckCircle2,
  'status.failed': XCircle,
  // Contact relationship states. Direction is the arrow of the last email: in or out.
  'status.frequent': Activity,
  'status.quiet': Clock,
  'status.neverAnswered': MessageSquareOff,
  'status.lastInbound': ArrowLeft,
  'status.lastOutbound': ArrowRight,
  'status.unmatchedAddress': AtSign,
  'status.openWork': ListChecks,
  // A calendar event that repeats; the calendar grid marks it and keeps it out of drag and drop.
  'status.recurring': Repeat,
  // Email assessment marks: importance, urgency; prepared = SARA has a draft or suggestion ready (never the spark).
  'status.importance': ImportanceWeightTilde,
  'status.urgency': UrgencyClockAlert,
  'status.prepared': FilePen,
  // One canonical design (10.21, 2026-12-25): semantics for the glyphs product code imported from the vendor.
  'status.securityWarning': ShieldAlert,
  'status.notStarted': CircleDashed,
  'status.offline': WifiOff,
  'status.read': MailOpen,
  'status.fileWarning': FileWarning,
  'status.fileApproved': FileCheck2,
} as const satisfies Record<`status.${string}`, LucideIcon>
