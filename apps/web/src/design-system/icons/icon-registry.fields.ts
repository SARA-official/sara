/**
 * These five registry files are the complete blast radius of an icon-vendor change.
 * Field-type semantics are used by schema-driven property rows; product code must never import
 * `lucide-react` directly.
 */
import {
  AlignLeft,
  ArrowUpRight,
  Calculator,
  CalendarClock,
  CalendarDays,
  CheckSquare2,
  CircleDot,
  ExternalLink,
  Globe,
  Hash,
  ListChecks,
  Mail,
  UserRound,
  type LucideIcon,
} from 'lucide-react'

export const fieldIconRegistry = {
  'field.text': AlignLeft,
  'field.number': Hash,
  'field.date': CalendarDays,
  // A start date (Boards v7 card properties and the timeline's date field): calendar with a clock.
  'field.startDate': CalendarClock,
  'field.select': CircleDot,
  'field.multiSelect': ListChecks,
  'field.checkbox': CheckSquare2,
  'field.relation': ArrowUpRight,
  'field.user': UserRound,
  'field.url': ExternalLink,
  'field.website': Globe,
  'field.email': Mail,
  'field.computed': Calculator,
} as const satisfies Record<`field.${string}`, LucideIcon>
