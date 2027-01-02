'use client'

import Link from 'next/link'
import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import {
  Alert,
  AlertDescription,
  Badge,
  Button,
  Input,
  ListRow,
  PanelCard,
  SaraIcon,
  Sheet,
  SheetContent,
  Skeleton,
  StatTile,
  StateNotice,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from '@/design-system'
import type { CompanyPulseResponse, ObjectContextGraphResponse } from '@sara/contracts'
import {
  getActivityEventsDiagnostics,
  getActivityRecents,
  getCompanyPulse,
  getDailyActivityMetrics,
  getObjectBehavior,
  getObjectContextGraph,
  getSupportLevelOverview,
  isActivityIntelligenceForbidden,
  type ActivityEventDiagnosticRow,
  type ActivityEventsDiagnosticsResponse,
  type DailyUserMetric,
  type ObjectBehaviorProfile,
  type RecentActivityItem,
  type SupportLevelOverview,
} from '@/lib/api/activity-intelligence'

import { DashboardFrame } from './DashboardFrame'
import styles from './dashboard.module.css'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

const TABS = [
  ['overview', 'Overview'],
  ['time', 'Time'],
  ['navigation', 'Navigation'],
  ['objects', 'Objects'],
  ['tasks', 'Tasks'],
  ['sprints', 'Sprints'],
  ['support', 'Support'],
  ['sara-ai', 'SARA / AI'],
  ['relationships', 'Relationships'],
  ['context', 'Context'],
  ['quality', 'Quality'],
  ['events', 'Events'],
] as const

type ActivityTab = (typeof TABS)[number][0]
type ClickdummyBlockKind =
  | 'kpis'
  | 'bars'
  | 'rows'
  | 'table'
  | 'chart'
  | 'timeline'
  | 'heat'
  | 'funnel'
  | 'paired'
  | 'flow'
  | 'warns'
  | 'stream'
  | 'list'
  | 'actProg'
  | 'attn'

type ClickdummyBlock = {
  title: string
  kind: ClickdummyBlockKind
  status: 'partial' | 'na'
  description: string
  reason?: string
}

const CLICKDUMMY_WIDE_BLOCKS = new Set(['overview:Work stream', 'overview:Activity → Progress'])

const CLICKDUMMY_BLOCKS: Record<ActivityTab, readonly ClickdummyBlock[]> = {
  overview: [
    {
      title: 'Today',
      kind: 'kpis',
      status: 'na',
      description: 'Current-day workspace summary',
      reason: 'A current-day workspace aggregate is not returned by the authorized contract.',
    },
    {
      title: 'Work output today',
      kind: 'kpis',
      status: 'na',
      description: 'Completed work for today',
      reason: 'A current-day output aggregate is not returned by the authorized contract.',
    },
    {
      title: 'Today at a glance',
      kind: 'rows',
      status: 'na',
      description: 'Current-day activity signals',
      reason:
        'The available daily projection is user-scoped and does not expose this workspace aggregate.',
    },
    {
      title: 'Day shape',
      kind: 'rows',
      status: 'na',
      description: 'Activity shape across the day',
      reason: 'Hourly activity buckets are not returned by the authorized sources.',
    },
    {
      title: 'Work stream',
      kind: 'stream',
      status: 'partial',
      description: 'Distinct recently opened objects; newest eight shown chronologically',
    },
    {
      title: 'Activity → Progress',
      kind: 'actProg',
      status: 'partial',
      description: 'Measured activity and progress signals',
    },
    {
      title: 'Activity over time',
      kind: 'chart',
      status: 'partial',
      description:
        'Daily metrics in the selected window; unavailable duration fields are n/a, a measured zero is shown as zero',
    },
    {
      title: 'Top objects',
      kind: 'bars',
      status: 'na',
      description: 'Most active objects',
      reason: 'No authorized object-ranking aggregate is returned.',
    },
    {
      title: 'Needs attention',
      kind: 'attn',
      status: 'partial',
      description: 'Measured backlog and support signals',
    },
    {
      title: 'Attention',
      kind: 'rows',
      status: 'na',
      description: 'Attention concentration',
      reason: 'An attention score and its calculation basis are not returned.',
    },
    {
      title: 'Attention moved mostly between',
      kind: 'bars',
      status: 'na',
      description: 'Attention transitions',
      reason: 'Cross-object attention transitions are not returned.',
    },
    {
      title: 'Recent work',
      kind: 'list',
      status: 'partial',
      description: 'Recent authorized destinations',
    },
    {
      title: 'SARA contribution',
      kind: 'rows',
      status: 'na',
      description: 'SARA-attributed work output',
      reason: 'The available SARA counters do not attribute completed work.',
    },
    {
      title: 'SARA runtime',
      kind: 'kpis',
      status: 'na',
      description: 'SARA runtime cost and latency',
      reason: 'Runtime cost and latency fields are not returned by Activity Intelligence.',
    },
    {
      title: 'Data quality',
      kind: 'kpis',
      status: 'na',
      description: 'Workspace data quality',
      reason: 'The quality contract is available on the Quality tab, not as this aggregate.',
    },
  ],
  time: [
    {
      title: 'Time',
      kind: 'kpis',
      status: 'partial',
      description: 'Authenticated-user daily time totals',
    },
    {
      title: 'Sessions',
      kind: 'kpis',
      status: 'partial',
      description: 'Authenticated-user session totals',
    },
    {
      title: 'Daily activity',
      kind: 'chart',
      status: 'partial',
      description:
        'Daily activity projection rows; unavailable duration fields are n/a, a measured zero is shown as zero',
    },
    {
      title: 'Session timeline',
      kind: 'timeline',
      status: 'na',
      description: 'Session start and end sequence',
      reason: 'Session-level timestamps are not returned by the daily projection.',
    },
    {
      title: 'Session length',
      kind: 'bars',
      status: 'na',
      description: 'Session length distribution',
      reason: 'Session-level duration distribution is not returned.',
    },
    {
      title: 'Working pattern',
      kind: 'heat',
      status: 'na',
      description: 'Working pattern heatmap',
      reason: 'Hourly and weekday buckets are not returned.',
    },
    {
      title: 'Breaks',
      kind: 'rows',
      status: 'na',
      description: 'Break intervals',
      reason: 'Break intervals cannot be derived safely from daily totals.',
    },
    {
      title: 'Day of week',
      kind: 'bars',
      status: 'na',
      description: 'Weekday comparison',
      reason: 'A weekday aggregate is not returned.',
    },
  ],
  navigation: [
    {
      title: 'Surface time',
      kind: 'bars',
      status: 'partial',
      description: 'Surface-open counts from daily metrics',
    },
    {
      title: 'Top transitions',
      kind: 'bars',
      status: 'na',
      description: 'Most common surface transitions',
      reason: 'Transition pairs are not returned by the authorized event contract.',
    },
    {
      title: 'Switch rates',
      kind: 'rows',
      status: 'na',
      description: 'Surface switching rate',
      reason: 'A switch-rate denominator is not available.',
    },
    {
      title: 'Entry points',
      kind: 'bars',
      status: 'na',
      description: 'Navigation entry points',
      reason: 'Entry-point aggregation is not returned.',
    },
    {
      title: 'Devices',
      kind: 'bars',
      status: 'na',
      description: 'Device distribution',
      reason: 'Device distribution is not returned as an authorized aggregate.',
    },
    {
      title: 'Navigation timeline',
      kind: 'list',
      status: 'partial',
      description:
        'Canonical navigation-only events are unavailable; unfiltered diagnostics are shown separately',
    },
    {
      title: 'Route usage',
      kind: 'table',
      status: 'na',
      description: 'Route usage ranking',
      reason: 'Route ranking is not returned as an aggregate.',
    },
  ],
  objects: [
    { title: 'Recents', kind: 'list', status: 'partial', description: 'Recent authorized objects' },
    {
      title: 'Top objects',
      kind: 'bars',
      status: 'na',
      description: 'Object ranking',
      reason: 'No authorized object-ranking aggregate is returned.',
    },
    {
      title: 'Object engagement',
      kind: 'table',
      status: 'na',
      description: 'Object engagement distribution',
      reason: 'Engagement distribution is not returned.',
    },
    {
      title: 'Revisit pattern',
      kind: 'bars',
      status: 'na',
      description: 'Object revisit pattern',
      reason: 'Revisit intervals are not returned.',
    },
    {
      title: 'Attention concentration',
      kind: 'bars',
      status: 'na',
      description: 'Attention by object',
      reason: 'Attention concentration is not returned.',
    },
    {
      title: 'Object scores',
      kind: 'bars',
      status: 'na',
      description: 'Comparable object scores',
      reason: 'A cross-object score aggregate is not returned.',
    },
    {
      title: 'Behaviour',
      kind: 'rows',
      status: 'partial',
      description: 'Selected-object behavior profile',
    },
  ],
  tasks: [
    {
      title: 'Task snapshot',
      kind: 'kpis',
      status: 'partial',
      description: 'Measured task and backlog counts',
    },
    {
      title: 'Status',
      kind: 'bars',
      status: 'na',
      description: 'Task status distribution',
      reason: 'A complete status distribution is not returned.',
    },
    {
      title: 'Priority',
      kind: 'bars',
      status: 'na',
      description: 'Task priority distribution',
      reason: 'Priority distribution is not returned.',
    },
    {
      title: 'Task flow',
      kind: 'rows',
      status: 'na',
      description: 'Task lifecycle flow',
      reason: 'A complete lifecycle flow is not returned.',
    },
    {
      title: 'Cycle time',
      kind: 'rows',
      status: 'na',
      description: 'Task cycle-time distribution',
      reason: 'Task start and completion intervals are not returned.',
    },
    {
      title: 'Deadline performance',
      kind: 'bars',
      status: 'na',
      description: 'Deadline performance',
      reason: 'Deadline and completion timestamps are not returned together.',
    },
    {
      title: 'Waiting and blockers',
      kind: 'table',
      status: 'na',
      description: 'Waiting and blocker reasons',
      reason: 'Waiting and blocker reason aggregates are not returned.',
    },
    {
      title: 'Churn',
      kind: 'rows',
      status: 'na',
      description: 'Task churn',
      reason: 'Task churn events are not returned as an aggregate.',
    },
    {
      title: 'Coverage and results',
      kind: 'rows',
      status: 'na',
      description: 'Task coverage and results',
      reason: 'Coverage-to-result attribution is not returned.',
    },
    {
      title: 'Touched but not progressed',
      kind: 'list',
      status: 'na',
      description: 'Touched without progress',
      reason: 'A safe touched-without-progress predicate is not available.',
    },
  ],
  sprints: [
    { title: 'Sprints', kind: 'kpis', status: 'partial', description: 'Measured sprint activity' },
    {
      title: 'Planned vs actual',
      kind: 'paired',
      status: 'na',
      description: 'Sprint plan variance',
      reason: 'Comparable planned and actual sprint outcomes are not returned.',
    },
    {
      title: 'Outcome',
      kind: 'bars',
      status: 'na',
      description: 'Sprint outcomes',
      reason: 'Outcome distribution is not returned.',
    },
    {
      title: 'Friction reason',
      kind: 'bars',
      status: 'na',
      description: 'Sprint friction reasons',
      reason: 'Sprint friction reasons are not returned.',
    },
    {
      title: 'Energy before → after',
      kind: 'heat',
      status: 'na',
      description: 'Energy change',
      reason: 'Energy signals are not collected by Activity Intelligence.',
    },
    {
      title: 'Support mode',
      kind: 'bars',
      status: 'na',
      description: 'Support mode by sprint',
      reason: 'Support mode is not returned.',
    },
    {
      title: 'Context',
      kind: 'rows',
      status: 'na',
      description: 'Sprint context',
      reason: 'Calendar, email, and meeting context are not returned.',
    },
  ],
  support: [
    {
      title: 'Friction snapshot',
      kind: 'kpis',
      status: 'partial',
      description: 'Measured support and friction summary',
    },
    {
      title: 'Friction reasons',
      kind: 'bars',
      status: 'na',
      description: 'Friction reason distribution',
      reason: 'Only the most common reason is returned, not its distribution.',
    },
    {
      title: 'Support funnel',
      kind: 'funnel',
      status: 'na',
      description: 'Support progression',
      reason: 'Support stage transitions are not returned.',
    },
    {
      title: 'Support level',
      kind: 'bars',
      status: 'partial',
      description: 'Tenant-scoped support projection with task rows',
    },
    {
      title: 'What support did',
      kind: 'rows',
      status: 'na',
      description: 'Support outcomes',
      reason: 'Support outcomes are not returned.',
    },
    {
      title: 'Waiting for',
      kind: 'table',
      status: 'na',
      description: 'Waiting dependencies',
      reason: 'Dependency-waiting detail is not returned.',
    },
  ],
  'sara-ai': [
    {
      title: 'SARA actions',
      kind: 'kpis',
      status: 'partial',
      description: 'Measured suggestion activity',
    },
    {
      title: 'AI runtime',
      kind: 'rows',
      status: 'na',
      description: 'AI runtime measures',
      reason: 'Runtime duration, cost, and token fields are not returned.',
    },
    {
      title: 'Model mix',
      kind: 'bars',
      status: 'na',
      description: 'Model usage mix',
      reason: 'Model identity and usage counts are not returned.',
    },
    {
      title: 'Who did the work',
      kind: 'bars',
      status: 'na',
      description: 'Human versus SARA attribution',
      reason: 'Work attribution is not returned.',
    },
    {
      title: 'Permissions',
      kind: 'rows',
      status: 'partial',
      description: 'Permission request outcomes',
    },
    {
      title: 'Tool calls',
      kind: 'table',
      status: 'na',
      description: 'Tool call outcomes',
      reason: 'Tool-call detail is not returned beyond daily counters.',
    },
    {
      title: 'Failures',
      kind: 'rows',
      status: 'na',
      description: 'SARA failure detail',
      reason: 'Failure reasons are not returned.',
    },
  ],
  relationships: [
    {
      title: 'Graph',
      kind: 'kpis',
      status: 'partial',
      description: 'Selected-object relationship graph',
    },
    {
      title: 'Object graph',
      kind: 'flow',
      status: 'partial',
      description: 'Authorized graph relationships for the selected object',
    },
    {
      title: 'Relation types',
      kind: 'bars',
      status: 'na',
      description: 'Relationship type distribution',
      reason: 'A relationship type aggregate is not returned.',
    },
    {
      title: 'Where they come from',
      kind: 'bars',
      status: 'na',
      description: 'Relationship provenance summary',
      reason: 'Cross-graph provenance aggregation is not returned.',
    },
    {
      title: 'Relationships',
      kind: 'table',
      status: 'partial',
      description: 'Authorized relationship rows',
    },
    {
      title: 'Work rollups',
      kind: 'rows',
      status: 'na',
      description: 'Relationship work rollups',
      reason: 'Relationship-to-work rollups are not returned.',
    },
  ],
  context: [
    {
      title: 'Calendar',
      kind: 'rows',
      status: 'na',
      description: 'Calendar context',
      reason: 'Calendar data is not connected to Activity Intelligence.',
    },
    {
      title: 'Email',
      kind: 'rows',
      status: 'na',
      description: 'Email context',
      reason: 'Email data is not connected to Activity Intelligence.',
    },
    {
      title: 'Meetings per day',
      kind: 'chart',
      status: 'na',
      description: 'Meeting volume',
      reason: 'Meeting data is not connected to Activity Intelligence.',
    },
    {
      title: 'Email volume',
      kind: 'bars',
      status: 'na',
      description: 'Email volume',
      reason: 'Email data is not connected to Activity Intelligence.',
    },
    {
      title: 'Tracked activity vs scheduled context',
      kind: 'timeline',
      status: 'na',
      description: 'Activity and schedule comparison',
      reason: 'Scheduled context is not returned, so no comparison is inferred.',
    },
  ],
  quality: [
    {
      title: 'Events',
      kind: 'kpis',
      status: 'partial',
      description: 'Diagnostic event quality totals',
    },
    {
      title: 'Lifecycle quality',
      kind: 'kpis',
      status: 'partial',
      description: 'Diagnostic lifecycle completeness',
    },
    {
      title: 'Coverage',
      kind: 'bars',
      status: 'na',
      description: 'Coverage score',
      reason: 'A single coverage score is not defined by the contract.',
    },
    {
      title: 'Ingest lag',
      kind: 'chart',
      status: 'na',
      description: 'Ingest lag distribution',
      reason: 'Lag distribution is not returned.',
    },
    {
      title: 'Coverage by surface',
      kind: 'bars',
      status: 'na',
      description: 'Surface coverage',
      reason: 'Surface coverage aggregation is not returned.',
    },
    {
      title: 'Coverage by client',
      kind: 'bars',
      status: 'na',
      description: 'Client coverage',
      reason: 'Client coverage aggregation is not returned.',
    },
    {
      title: 'Warnings',
      kind: 'warns',
      status: 'partial',
      description: 'Measured quality warnings',
    },
  ],
  events: [
    {
      title: 'Recent activity events',
      kind: 'table',
      status: 'partial',
      description: 'Diagnostic event feed for the current filters; no bounded period is applied',
    },
    {
      title: 'Event types in scope',
      kind: 'bars',
      status: 'na',
      description: 'Event type distribution',
      reason: 'The contract exposes a count, not the event-type breakdown.',
    },
    {
      title: 'What a row opens',
      kind: 'rows',
      status: 'na',
      description: 'Event row drill-down',
      reason: 'No event detail route or drill-down contract is available.',
    },
  ],
}

// These labels are the named child rows/stages/measures in the clickdummy. They
// are structural descriptors, not values: an unavailable child must remain
// visible as n/a instead of collapsing the card to one generic placeholder.
const CLICKDUMMY_CHILDREN: Record<string, readonly string[]> = {
  'overview:Today': ['Active time', 'Visible time', 'Idle time', 'Sessions', 'Active ratio'],
  'overview:Work output today': [
    'Objects touched',
    'Object switches',
    'Surface switches',
    'Tasks progressed',
    'Completed',
  ],
  'overview:Today at a glance': ['Most time', 'Most progress', 'Needs attention'],
  'overview:Day shape': [
    'First activity',
    'Last activity',
    'Workday span',
    'Longest session',
    'Top surface',
    'Top object',
  ],
  'overview:Work stream': ['Meeting Agenda', 'Follow-up application', 'Chat · North questions'],
  'overview:Activity → Progress': [
    'Objects touched',
    'Object switches',
    'Visible time',
    'Active time',
    'Tasks progressed',
    'Completed',
    'Moved to review',
    'Blocker cleared',
  ],
  'overview:Activity over time': ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'],
  'overview:Top objects': [
    'Meeting agenda North',
    'Follow-up application',
    'Machinery offer',
    'Anna Berger',
    'North statistics',
  ],
  'overview:Needs attention': [
    'Open tasks',
    'Overdue',
    'Blocked',
    'Waiting',
    'High friction',
    'Stale',
    'Follow-up application',
    'North statistics',
    'Machinery proposal wording',
  ],
  'overview:Attention': [
    'Focused work blocks',
    'Average uninterrupted block',
    'Objects revisited',
    'Rapid switches (< 2 min)',
    'Switches per session',
    'Median return latency',
    'Top-3 share of active time',
  ],
  'overview:Attention moved mostly between': [
    'North agenda ↔ Follow-up application',
    'Notes → Tasks',
    'Task ↔ Contact',
  ],
  'overview:Recent work': [
    'Meeting agenda Project North',
    'Follow-up application',
    'Machinery offer — proposal',
    'Anna Berger',
    'North statistics',
  ],
  'overview:SARA contribution': [
    'Suggestions accepted',
    'Saved context switches',
    'Support offered → accepted',
  ],
  'overview:SARA runtime': ['Suggestions', 'Accepted', 'AI calls', 'Tool calls', 'Errors'],
  'overview:Data quality': ['Tracking quality', 'Projection lag', 'Full v2 events', 'Legacy share'],
  'time:Time': ['Active', 'Visible', 'Idle', 'Active ratio'],
  'time:Sessions': ['Sessions', 'Average', 'Median', 'Longest', 'Unique human time'],
  'time:Daily activity': ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'],
  'time:Session timeline': [
    '08:34 — 09:21',
    '09:48 — 11:13',
    '12:06 — 12:31',
    '13:04 — 15:22',
    '15:40 — 16:12',
    '17:05 — 18:47',
  ],
  'time:Session length': ['Under 10 min', '10 – 30 min', '30 – 60 min', '1 – 2 h', 'Over 2 h'],
  'time:Working pattern': [
    'Mo',
    'Tu',
    'We',
    'Th',
    'Fr',
    'Sa',
    'Su',
    '06–08',
    '08–10',
    '10–12',
    '12–14',
    '14–16',
    '16–18',
    '18–20',
  ],
  'time:Breaks': [
    'Median break',
    'Longest break',
    'Breaks under 5 min',
    'Parallel sessions',
    'Week over week',
  ],
  'time:Day of week': [
    'Monday',
    'Tuesday',
    'Wednesday',
    'Thursday',
    'Friday',
    'Saturday',
    'Sunday',
  ],
  'navigation:Surface time': ['Notes', 'Tasks', 'Chat', 'Contacts', 'Settings'],
  'navigation:Top transitions': [
    'Notes → Tasks',
    'Tasks → Chat',
    'Chat → Contacts',
    'Tasks → Notes',
    'Contacts → Notes',
  ],
  'navigation:Switch rates': [
    'Object switches',
    'Surface switches',
    'Per session',
    'Per active hour',
    'Top surface',
  ],
  'navigation:Entry points': ['Sidebar', 'Search', 'Chat', 'Direct', 'Notification', 'Deep link'],
  'navigation:Devices': ['Desktop web', 'iPad', 'Phone'],
  'navigation:Navigation timeline': [
    'Notes · Meeting agenda North',
    'Tasks · Follow-up application',
    'Tasks · North statistics',
    'Chat · Machinery offer',
    'Contacts · Anna Berger',
  ],
  'navigation:Route usage': ['Route', 'Opens', 'Time', 'Entry'],
  'objects:Recents': [
    'Meeting agenda Project North',
    'Machinery offer — proposal',
    'Follow-up application',
    'Anna Berger',
    'North statistics',
  ],
  'objects:Top objects': [
    'Meeting agenda North',
    'Follow-up application',
    'Machinery offer',
    'Anna Berger',
    'North statistics',
    'Active',
    'View',
    'Opens',
    'Sessions',
  ],
  'objects:Object engagement': [
    'Object',
    'Type',
    'Last',
    'Opens',
    'Sessions',
    'Active',
    'Visible',
    'Active %',
  ],
  'objects:Revisit pattern': ['Opened once', 'Revisited 2–5×', 'Revisited over 5×'],
  'objects:Attention concentration': ['Top 3 objects', 'Top 10 objects', 'All others'],
  'objects:Object scores': ['Stale', 'Friction', 'Support needed', 'Drift'],
  'objects:Behaviour': [
    'Updates',
    'Completed',
    'Postponed',
    'Blocked / unblocked',
    'Reopened',
    'Longest stagnation',
  ],
  'tasks:Task snapshot': ['Open', 'Overdue', 'Blocked', 'Waiting', 'Due soon'],
  'tasks:Status': ['Backlog', 'Todo', 'In progress', 'Review', 'Done'],
  'tasks:Priority': ['Urgent', 'High', 'Medium', 'Low'],
  'tasks:Task flow': [
    'Created',
    'Started',
    'Completed',
    'Blocked',
    'Postponed',
    'Reopened',
    'Net open work',
  ],
  'tasks:Cycle time': [
    'Created → started',
    'Started → completed',
    'Created → completed',
    'Task age',
    'Time to first result',
  ],
  'tasks:Deadline performance': ['Before due date', 'On due date', 'Late'],
  'tasks:Waiting and blockers': ['Task', 'Waiting for', 'Since', 'Follow-up'],
  'tasks:Churn': [
    'Reopen rate',
    'Block rate',
    'Postpone rate',
    'Most status changes',
    'Most due-date changes',
  ],
  'tasks:Coverage and results': [
    'Definition of done',
    'Next action set',
    'Subtask progress',
    'Blocked subtasks',
    'Results draft / final',
  ],
  'tasks:Touched but not progressed': [
    'Wiener Anlagen renewal',
    'Website copy handover',
    'Q4 hiring plan',
  ],
  'sprints:Sprints': ['Sprints', 'Completed', 'Abandoned', 'Cancelled', 'Completion rate'],
  'sprints:Planned vs actual': [
    'North application',
    'Inbox cleanup',
    'Contacts review',
    'Proposal wording',
  ],
  'sprints:Outcome': ['Completed', 'Partial', 'Abandoned', 'Cancelled'],
  'sprints:Friction reason': ['Missing information', 'Too big', 'Waiting for someone', 'Unclear'],
  'sprints:Energy before → after': ['Low', 'Medium', 'High'],
  'sprints:Support mode': ['Guided', 'On request', 'Silent'],
  'sprints:Context': ['By hat', 'By initiative', 'By goal', 'By object', 'Best time of day'],
  'support:Friction snapshot': [
    'High friction',
    'Medium friction',
    'Low friction',
    'Waiting',
    'Blocked',
  ],
  'support:Friction reasons': [
    'Missing information',
    'Too big',
    'Waiting for someone',
    'Unclear',
    'Forgot',
    'Hate this',
  ],
  'support:Support funnel': ['Offered', 'Accepted', 'Rejected', 'Ignored'],
  'support:Support level': ['Level 1 · hint', 'Level 2 · draft', 'Level 3 · done for you'],
  'support:What support did': [
    'Accepted support',
    'Task progressed within 24h',
    'No change after 24h',
    'Median response latency',
    'Most common type',
  ],
  'support:Waiting for': ['Object', 'Waiting for', 'Since', 'Friction'],
  'sara-ai:SARA actions': ['Generated', 'Accepted', 'Rejected', 'Ignored', 'Edited'],
  'sara-ai:AI runtime': [
    'AI calls',
    'Input tokens',
    'Output tokens',
    'Reasoning tokens',
    'Avg tokens per call',
    'Errors',
  ],
  'sara-ai:Model mix': ['GPT-5.6', 'Claude', 'Local small'],
  'sara-ai:Who did the work': ['Human', 'SARA', 'Agent', 'Automation', 'System'],
  'sara-ai:Permissions': ['Requested', 'Approved', 'Denied', 'Median decision time'],
  'sara-ai:Tool calls': ['Tool', 'Calls', 'Success', 'Failed', 'Median'],
  'sara-ai:Failures': [
    'Validation failures',
    'Execution failures',
    'Retried and passed',
    'Unrecovered',
  ],
  'relationships:Graph': [
    'Relations',
    'Nodes',
    'Confirmed',
    'Median confidence',
    'Canonical',
    'Activity',
  ],
  'relationships:Object graph': [
    'Anna Berger → stakeholder of → Meeting agenda North',
    'Project North → contains → Meeting agenda North',
    'Meeting agenda North → leads to → Follow-up application',
    'Meeting agenda North → mentions → Board meeting 24.09.',
  ],
  'relationships:Relation types': [
    'related_to',
    'contains',
    'references',
    'stakeholder_of',
    'blocks',
  ],
  'relationships:Where they come from': ['System', 'SARA inference', 'Human'],
  'relationships:Relationships': ['Source', 'Relationship', 'Target', 'Conf.', 'Confirmed'],
  'relationships:Work rollups': [
    'Project North',
    'Industrial machinery',
    'Highest degree',
    'Inbound / outbound',
  ],
  'context:Calendar': [
    'Meetings',
    'Scheduled time',
    'Back-to-back blocks',
    'Busiest day',
    'Peak hour',
  ],
  'context:Email': ['Inbound', 'Outbound', 'Threads', 'Peak hour', 'After hours'],
  'context:Meetings per day': ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'],
  'context:Email volume': [
    'Monday',
    'Tuesday',
    'Wednesday',
    'Thursday',
    'Friday',
    'Saturday',
    'Sunday',
  ],
  'context:Tracked activity vs scheduled context': ['Active work', 'Meetings'],
  'quality:Events': ['Events', 'Event types', 'Valid rate', 'Projection lag', 'Unaggregated'],
  'quality:Lifecycle quality': [
    'Destination opens',
    'Destination closes',
    'Orphan closes',
    'Stale opens',
    'Missing visit ID',
    'Missing title',
    'Missing href',
    'Missing object ID',
  ],
  'quality:Coverage': ['Full v2 event', 'Partial', 'Legacy'],
  'quality:Ingest lag': ['<100ms', '100–250', '250–500', '0.5–1s', '1–2s', '>2s'],
  'quality:Coverage by surface': ['Tasks', 'Notes', 'Chat', 'Contacts', 'Settings'],
  'quality:Coverage by client': ['Web 16.0.10', 'Web 16.0.9', 'iPad', 'Phone'],
  'quality:Warnings': [
    'Legacy events without a surface — they cannot be attributed to an area',
    'Events missing a visit ID — lifecycle pairs stay open',
    'Orphan closes without a matching open',
    'Stale open visits older than 24h',
  ],
  'events:Recent activity events': [
    'Time',
    'Event',
    'Actor',
    'Surface',
    'Object',
    'Result',
    'Duration',
    'Session',
  ],
  'events:Event types in scope': [
    'surface.opened',
    'surface.closed',
    'object.opened',
    'object.closed',
    'task.updated',
    'support.offered',
  ],
  'events:What a row opens': ['Event and context', 'Object', 'Timing', 'Lifecycle', 'Metadata'],
}

const CLICKDUMMY_AUTHORIZED_ALIASES: Record<string, Record<string, string>> = {
  'tasks:Task snapshot': {
    Open: 'Open backlog',
    Overdue: 'Overdue backlog',
    Blocked: 'Blocked backlog',
  },
  'time:Time': { Active: 'Active duration', Visible: 'Visible duration', Idle: 'Idle duration' },
  'sara-ai:SARA actions': {
    Generated: 'Workspace — suggestions generated',
    Accepted: 'Workspace — suggestions accepted',
  },
  'sara-ai:Permissions': {
    Requested: 'Authenticated user — requested',
    Approved: 'Authenticated user — approved',
    Denied: 'Authenticated user — denied',
  },
  'quality:Events': { Events: 'Events in scope', 'Event types': 'Event types' },
  'quality:Lifecycle quality': {
    'Destination opens': 'Destination opens',
    'Destination closes': 'Destination closes',
    'Missing visit ID': 'Missing visit IDs',
  },
}

const CLICKDUMMY_NEUTRAL_CHILD_SLOTS: Record<
  string,
  { prefix: string; indexes?: readonly number[] }
> = {
  'overview:Work stream': { prefix: 'Work item' },
  'overview:Top objects': { prefix: 'Object' },
  'overview:Needs attention': { prefix: 'Attention item', indexes: [6, 7, 8] },
  'overview:Attention moved mostly between': { prefix: 'Object transition' },
  'overview:Recent work': { prefix: 'Recent object' },
  'navigation:Navigation timeline': { prefix: 'Navigation event' },
  'objects:Recents': { prefix: 'Recent object' },
  'objects:Top objects': { prefix: 'Object', indexes: [0, 1, 2, 3, 4] },
  'tasks:Touched but not progressed': { prefix: 'Task' },
  'sprints:Planned vs actual': { prefix: 'Sprint' },
  'relationships:Object graph': { prefix: 'Relationship' },
  'relationships:Work rollups': { prefix: 'Related object', indexes: [0, 1] },
}

const CLICKDUMMY_TABLE_COLUMNS: Record<string, readonly string[]> = {
  'Route usage': ['Route', 'Opens', 'Time', 'Entry'],
  'Object engagement': [
    'Object',
    'Type',
    'Last',
    'Opens',
    'Sessions',
    'Active',
    'Visible',
    'Active %',
  ],
  'Waiting and blockers': ['Task', 'Waiting for', 'Since', 'Follow-up'],
  'Waiting for': ['Object', 'Waiting for', 'Since', 'Friction'],
  'Tool calls': ['Tool', 'Calls', 'Success', 'Failed', 'Median'],
  Relationships: ['Source', 'Relationship', 'Target', 'Conf.', 'Confirmed'],
  'Recent activity events': [
    'Time',
    'Event',
    'Actor',
    'Surface',
    'Object',
    'Result',
    'Duration',
    'Session',
  ],
}

function toFiniteNumber(value: number | string | null | undefined): number | null {
  if (value === null || value === undefined || value === '') return null
  const number = typeof value === 'string' ? Number(value) : value
  return Number.isFinite(number) ? number : null
}

function formatNumber(value: number | string | null | undefined): string {
  if (value === null || value === undefined || value === '') return 'n/a'
  const number = typeof value === 'string' ? Number(value) : value
  return Number.isFinite(number) ? new Intl.NumberFormat().format(number) : 'n/a'
}

// An unmeasurable duration and a measured zero are different facts and must never render the same
// way. `null`, `undefined`, `''`, a non-finite parse and a negative value are all "the system does
// not have this measurement" -- they render `n/a`. A numeric `0` is a measurement whose value is
// zero, and it renders in this function's own scale (`0ms`), exactly like any other measured value.
function formatDuration(value: number | string | null | undefined): string {
  if (value === null || value === undefined || value === '') return 'n/a'
  const milliseconds = typeof value === 'string' ? Number(value) : value
  if (!Number.isFinite(milliseconds) || milliseconds < 0) return 'n/a'
  if (milliseconds < 1000) return `${Math.round(milliseconds)}ms`
  const minutes = milliseconds / 60_000
  if (minutes < 1) return `${(milliseconds / 1000).toFixed(1)}s`
  return `${minutes.toFixed(1)}m`
}

// "Available" is about whether a measurement exists, not about whether it is greater than zero. A
// measured zero is available and keeps its place in the chart and in the chart's value table; only
// an absent, non-finite or negative value is `null` here.
function toAvailableDuration(value: number | string | null | undefined): number | null {
  const milliseconds = toFiniteNumber(value)
  return milliseconds !== null && milliseconds >= 0 ? milliseconds : null
}

function formatEventDuration(
  event: Pick<ActivityEventDiagnosticRow, 'event_type' | 'duration_ms'>
): string {
  const duration = formatDuration(event.duration_ms)
  if (duration === 'n/a') return duration
  if (event.event_type === 'surface.closed') return `${duration} (surface visible time)`
  if (event.event_type === 'object.closed') return `${duration} (object visible duration)`
  return duration
}

function formatTimestamp(value: string | null | undefined): string {
  if (!value) return 'n/a'
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? 'n/a' : formatDisplayStamp(null, date, undefined, { style: STAMP.full })
}

function formatLabel(value: string | null | undefined): string {
  if (!value) return 'n/a'
  return value.replace(/[_-]+/g, ' ').replace(/\b\w/g, (letter) => letter.toUpperCase())
}

function createDailyDateWindow() {
  const to = new Date()
  const from = new Date(to)
  from.setUTCDate(from.getUTCDate() - 30)
  return { from: from.toISOString(), to: to.toISOString() }
}

function newestFirst<T extends { occurred_at: string }>(rows: readonly T[]): T[] {
  return [...rows].sort(
    (left, right) => Date.parse(right.occurred_at) - Date.parse(left.occurred_at)
  )
}

function Metric({
  label,
  value,
  detail,
}: {
  label: string
  value: string | number
  detail?: string
}) {
  return <StatTile appearance="plain" size="sm" label={label} value={value} hint={detail} />
}

function Unavailable({ reason }: { reason: string }) {
  return (
    <p className={styles.unavailable}>
      <span className={styles.strong}>n/a</span> <span>{reason}</span>
    </p>
  )
}

function QueryNotice({
  loading,
  error,
  label,
}: {
  loading: boolean
  error: Error | null
  label: string
}) {
  if (loading) {
    return (
      <div className={styles.rows} role="status" aria-label={`Loading ${label}`}>
        <Skeleton size="sm" />
        <Skeleton size="lg" />
      </div>
    )
  }
  if (error) {
    return <Unavailable reason={`${label} is unavailable for this authorized scope.`} />
  }
  return null
}

function relationshipLabel(
  relationship: ObjectContextGraphResponse['graph']['relationships'][number]
): string {
  return `${relationship.source_object_type} ${relationship.relationship_type} ${relationship.target_object_type}`
}

export function ActivityOverviewPage() {
  const [activeTab, setActiveTab] = useState<(typeof TABS)[number][0]>('overview')
  const [eventType, setEventType] = useState('')
  const [surface, setSurface] = useState('')
  const [eventCursor, setEventCursor] = useState<string>()
  const [selectedObject, setSelectedObject] = useState<RecentActivityItem | null>(null)
  const [drillOpen, setDrillOpen] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [dateWindow, setDateWindow] = useState(createDailyDateWindow)

  const pulseQuery = useQuery<CompanyPulseResponse, Error>({
    queryKey: ['activity-overview-company-pulse'],
    queryFn: ({ signal }) => getCompanyPulse({ windowDays: 30, linkLimit: 10, signal }),
    staleTime: 30_000,
    refetchInterval: 60_000,
    retry: false,
  })
  const dailyQuery = useQuery<DailyUserMetric[], Error>({
    queryKey: ['activity-overview-daily-metrics', dateWindow.from, dateWindow.to],
    queryFn: () =>
      getDailyActivityMetrics({
        ...dateWindow,
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      }),
    staleTime: 30_000,
    refetchInterval: 60_000,
    retry: false,
  })
  const recentsQuery = useQuery<RecentActivityItem[], Error>({
    queryKey: ['activity-overview-recents'],
    queryFn: () => getActivityRecents(20),
    staleTime: 30_000,
    refetchInterval: 60_000,
    retry: false,
  })
  const supportQuery = useQuery<SupportLevelOverview, Error>({
    queryKey: ['activity-overview-support'],
    queryFn: () => getSupportLevelOverview(20),
    staleTime: 30_000,
    refetchInterval: 60_000,
    retry: false,
  })
  const diagnosticsQuery = useQuery<ActivityEventsDiagnosticsResponse, Error>({
    queryKey: ['activity-overview-diagnostics'],
    queryFn: ({ signal }) => getActivityEventsDiagnostics({ limit: 100, signal }),
    staleTime: 30_000,
    refetchInterval: 60_000,
    retry: false,
  })
  const eventsQuery = useQuery<ActivityEventsDiagnosticsResponse, Error>({
    queryKey: ['activity-overview-event-stream', eventType, surface, eventCursor],
    queryFn: ({ signal }) =>
      getActivityEventsDiagnostics({
        eventType: eventType.trim() || undefined,
        surface: surface.trim() || undefined,
        limit: 100,
        cursor: eventCursor,
        signal,
      }),
    staleTime: 30_000,
    refetchInterval: 60_000,
    retry: false,
  })

  const activeObject = selectedObject ?? recentsQuery.data?.[0] ?? null
  const objectBehaviorQuery = useQuery<ObjectBehaviorProfile | null, Error>({
    queryKey: [
      'activity-overview-object-behavior',
      activeObject?.object_type,
      activeObject?.object_id,
    ],
    queryFn: () => getObjectBehavior(activeObject!.object_type, activeObject!.object_id),
    enabled: Boolean(activeObject),
    staleTime: 30_000,
    refetchInterval: 60_000,
    retry: false,
  })
  const graphQuery = useQuery<ObjectContextGraphResponse, Error>({
    queryKey: [
      'activity-overview-object-graph',
      activeObject?.object_type,
      activeObject?.object_id,
    ],
    queryFn: ({ signal }) =>
      getObjectContextGraph(activeObject!.object_type, activeObject!.object_id, 1, signal),
    enabled: Boolean(activeObject),
    staleTime: 30_000,
    refetchInterval: 60_000,
    retry: false,
  })

  const daily = dailyQuery.data ?? []
  const pulse = pulseQuery.data
  const diagnostics = diagnosticsQuery.data
  const eventStream = eventsQuery.data
  const support = supportQuery.data
  const recents = recentsQuery.data ?? []
  const coverageLimitations = pulse?.coverage.limitations
  const selectedContextEvent = activeObject
    ? diagnostics?.events.find(
        (event) =>
          event.object_type === activeObject.object_type &&
          event.object_id === activeObject.object_id
      )
    : undefined
  const hasAnyLoading = [
    pulseQuery,
    dailyQuery,
    recentsQuery,
    supportQuery,
    diagnosticsQuery,
    eventsQuery,
  ].some((query) => query.isLoading)
  const errors = [pulseQuery, dailyQuery, recentsQuery, supportQuery, diagnosticsQuery, eventsQuery]
    .map((query) => query.error)
    .filter((error): error is Error => Boolean(error))
  const diagnosticsAccessDenied = [pulseQuery, diagnosticsQuery, eventsQuery].some((query) =>
    isActivityIntelligenceForbidden(query.error)
  )

  async function refresh() {
    setRefreshing(true)
    setDateWindow(createDailyDateWindow())
    await Promise.all([
      pulseQuery.refetch(),
      dailyQuery.refetch(),
      recentsQuery.refetch(),
      supportQuery.refetch(),
      diagnosticsQuery.refetch(),
      eventsQuery.refetch(),
      activeObject ? objectBehaviorQuery.refetch() : Promise.resolve(),
      activeObject ? graphQuery.refetch() : Promise.resolve(),
    ])
    setRefreshing(false)
  }

  type BlockRow = {
    label: string
    value: string
    detail?: string
    chartValue?: number | null
    secondaryChartValue?: number | null
  }

  function blockRows(title: string): BlockRow[] {
    switch (title) {
      case 'Work stream':
      case 'Recent work':
      case 'Recents':
        return recents.slice(0, 5).map((item) => ({
          label: item.title,
          value: formatLabel(item.object_type),
          detail: formatTimestamp(item.last_opened_at),
        }))
      case 'Activity → Progress':
        return [
          { label: 'Events', value: formatNumber(pulse?.activity.event_count) },
          { label: 'Tasks completed', value: formatNumber(pulse?.activity.task_completed_count) },
          {
            label: 'Sprints completed',
            value: formatNumber(pulse?.activity.sprint_completed_count),
          },
        ]
      case 'Activity over time':
      case 'Daily activity':
        return daily
          .slice(0, 7)
          .reverse()
          .map((metric) => ({
            label: metric.metric_date,
            value: formatDuration(metric.total_active_ms),
            detail: `${formatNumber(metric.session_count)} sessions · idle ${formatDuration(metric.total_idle_ms)}`,
            chartValue: toAvailableDuration(metric.total_active_ms),
            secondaryChartValue: toAvailableDuration(metric.total_idle_ms),
          }))
      case 'Needs attention':
        return [
          { label: 'Open tasks', value: formatNumber(pulse?.backlog.open_count) },
          { label: 'Overdue', value: formatNumber(pulse?.backlog.overdue_count) },
          { label: 'Blocked', value: formatNumber(pulse?.backlog.blocked_count) },
          { label: 'High friction', value: formatNumber(support?.summary.elevated_support_count) },
        ]
      case 'Time':
        return [
          {
            label: 'Visible duration',
            value: 'n/a',
            detail: 'The API returns per-day rows; no authenticated-user period total is supplied.',
          },
          {
            label: 'Active duration',
            value: 'n/a',
            detail: 'The API returns per-day rows; no authenticated-user period total is supplied.',
          },
          {
            label: 'Idle duration',
            value: 'n/a',
            detail: 'The API returns per-day rows; no authenticated-user period total is supplied.',
          },
          {
            label: 'Active ratio',
            value: 'n/a',
            detail:
              'No backend period ratio is returned; the UI does not derive one from daily rows.',
          },
        ]
      case 'Sessions':
        return [
          {
            label: 'Sessions',
            value: 'n/a',
            detail: 'No authenticated-user period session total is supplied by the API.',
          },
          {
            label: 'Daily metric rows',
            value: formatNumber(daily.length),
            detail: 'Returned authenticated-user rows; not a session or active-day aggregate.',
          },
          {
            label: 'Daily object touches',
            value: 'n/a',
            detail: 'The API returns per-day unique counts; no window-distinct total is supplied.',
          },
        ]
      case 'Surface time':
        return [
          {
            label: 'Surface opens (count)',
            value: 'n/a',
            detail: 'The API returns per-day counts; no period open count is supplied.',
          },
          {
            label: 'Distinct surfaces',
            value: 'n/a',
            detail: 'A cross-day distinct count is not returned.',
          },
        ]
      case 'Navigation timeline':
        return []
      case 'Behaviour':
        return activeObject && objectBehaviorQuery.data
          ? [
              {
                label: 'Selected object',
                value: objectBehaviorQuery.data.object_title ?? activeObject.title,
              },
              { label: 'Open count', value: formatNumber(objectBehaviorQuery.data.open_count) },
              { label: 'Updates', value: formatNumber(objectBehaviorQuery.data.update_count) },
              {
                label: 'Recommended support level',
                value: formatNumber(objectBehaviorQuery.data.recommended_support_level),
              },
            ]
          : []
      case 'Task snapshot':
        return [
          {
            label: 'Open backlog',
            value: formatNumber(pulse?.backlog.open_count),
            detail: 'Current task rows',
          },
          {
            label: 'Overdue backlog',
            value: formatNumber(pulse?.backlog.overdue_count),
            detail: 'Current task rows',
          },
          {
            label: 'Blocked backlog',
            value: formatNumber(pulse?.backlog.blocked_count),
            detail: 'Current task rows',
          },
          {
            label: 'Completed (event window)',
            value: formatNumber(pulse?.activity.task_completed_count),
            detail: 'Workspace event count in the selected window',
          },
        ]
      case 'Sprints':
        return [
          {
            label: 'Workspace — started',
            value: formatNumber(pulse?.activity.sprint_started_count),
            detail: 'Workspace event window',
          },
          {
            label: 'Workspace — completed',
            value: formatNumber(pulse?.activity.sprint_completed_count),
            detail: 'Workspace event window',
          },
          {
            label: 'Authenticated user — planned minutes',
            value: 'n/a',
            detail:
              'No backend period plan total is supplied; daily sprint metadata is not rolled up in the UI.',
          },
        ]
      case 'Friction snapshot':
        return [
          {
            label: 'Tasks needing support',
            value: formatNumber(support?.summary.tasks_needing_support),
          },
          {
            label: 'Elevated support',
            value: formatNumber(support?.summary.elevated_support_count),
          },
          {
            label: 'Most common reason',
            value: formatLabel(support?.summary.most_common_friction_reason),
          },
        ]
      case 'Support level':
        return (support?.items ?? []).slice(0, 5).map((item) => ({
          label: item.title,
          value: formatNumber(item.support_level),
          detail: formatLabel(item.friction_reason),
        }))
      case 'SARA actions':
        return [
          {
            label: 'Workspace — suggestions generated',
            value: formatNumber(pulse?.activity.suggestion_generated_count),
            detail: 'Workspace event window',
          },
          {
            label: 'Workspace — suggestions accepted',
            value: formatNumber(pulse?.activity.suggestion_accepted_count),
            detail: 'Workspace event window',
          },
          {
            label: 'Authenticated user — daily generated',
            value: 'n/a',
            detail:
              'No authenticated-user period total is supplied; per-day rows remain available below.',
          },
        ]
      case 'Permissions':
        return [
          {
            label: 'Authenticated user — requested',
            value: 'n/a',
            detail:
              'No authenticated-user period total is supplied; per-day rows remain available below.',
          },
          {
            label: 'Authenticated user — approved',
            value: 'n/a',
            detail:
              'No authenticated-user period total is supplied; per-day rows remain available below.',
          },
          {
            label: 'Authenticated user — denied',
            value: 'n/a',
            detail:
              'No authenticated-user period total is supplied; per-day rows remain available below.',
          },
        ]
      case 'Graph':
      case 'Object graph':
      case 'Relationships':
        return (graphQuery.data?.graph.relationships ?? []).map((relationship) => ({
          label: relationshipLabel(relationship),
          value: formatLabel(relationship.source),
          detail: `Confidence ${formatNumber(relationship.confidence)}`,
        }))
      case 'Events':
        return diagnostics
          ? [
              { label: 'Events in scope', value: formatNumber(diagnostics.quality.total) },
              { label: 'Event types', value: formatNumber(diagnostics.quality.event_type_count) },
              {
                label: 'Invalid attempts',
                value: formatNumber(diagnostics.quality.invalid_event_count),
              },
            ]
          : []
      case 'Lifecycle quality':
        return diagnostics
          ? [
              {
                label: 'Destination opens',
                value: formatNumber(diagnostics.quality.destination_open_count),
              },
              {
                label: 'Destination closes',
                value: formatNumber(diagnostics.quality.destination_close_count),
              },
              {
                label: 'Missing visit IDs',
                value: formatNumber(diagnostics.quality.missing_visit_id),
              },
              {
                label: 'Orphan closes',
                value: formatNumber(diagnostics.quality.orphan_close_count),
              },
            ]
          : []
      case 'Warnings':
        return diagnostics
          ? [
              {
                label: 'Invalid attempts',
                value: formatNumber(diagnostics.quality.invalid_event_count),
              },
              {
                label: 'Missing object IDs',
                value: formatNumber(diagnostics.quality.missing_object_id),
              },
              {
                label: 'Missing surfaces',
                value: formatNumber(diagnostics.quality.missing_surface),
              },
              {
                label: 'Duplicate attempts',
                value: formatNumber(diagnostics.quality.duplicate_client_event_attempt_count),
              },
            ]
          : []
      case 'Recent activity events':
        return (eventStream?.events ?? []).slice(0, 5).map((event) => ({
          label: event.event_type,
          value: formatTimestamp(event.occurred_at),
          detail: event.object_title ?? event.object_type ?? 'n/a',
        }))
      default:
        return []
    }
  }

  function renderClickdummyBlock(block: ClickdummyBlock) {
    const rows = blockRows(block.title)
    const blockKey = `${activeTab}:${block.title}`
    const registeredChildLabels = CLICKDUMMY_CHILDREN[blockKey] ?? []
    const neutralSlots = CLICKDUMMY_NEUTRAL_CHILD_SLOTS[blockKey]
    const childLabels = registeredChildLabels.map((label, index) => {
      const isNeutral =
        neutralSlots && (!neutralSlots.indexes || neutralSlots.indexes.includes(index))
      return isNeutral ? `${neutralSlots.prefix} ${index + 1}` : label
    })
    const aliases = CLICKDUMMY_AUTHORIZED_ALIASES[blockKey] ?? {}
    const layout = CLICKDUMMY_WIDE_BLOCKS.has(blockKey) ? 'wide' : 'standard'
    const unavailableReason =
      block.reason ??
      (block.title === 'Behaviour' && !activeObject
        ? 'Select an authorized recent object to load its behavior profile.'
        : `${block.description} is unavailable because no authorized rows were returned.`)
    const consumedRows = new Set<BlockRow>()
    const structuralRows = registeredChildLabels.flatMap((registeredLabel, index) => {
      const isNeutralSlot =
        neutralSlots && (!neutralSlots.indexes || neutralSlots.indexes.includes(index))
      const isNeedsAttentionItem = blockKey === 'overview:Needs attention' && index >= 6
      if (isNeedsAttentionItem || (isNeutralSlot && rows.length > 0)) return []
      const authorizedLabel = aliases[registeredLabel] ?? registeredLabel
      const authorizedRow = rows.find((row) => row.label === authorizedLabel)
      if (authorizedRow) consumedRows.add(authorizedRow)
      return [
        authorizedRow
          ? { ...authorizedRow, label: childLabels[index] }
          : {
              label: childLabels[index],
              value: 'n/a',
              detail: 'No authorized value is returned for this measure.',
            },
      ]
    })
    const renderedRows = [...structuralRows, ...rows.filter((row) => !consumedRows.has(row))]

    const renderTable = (
      tableRows: readonly (readonly string[])[],
      emptyLabels: readonly string[] = []
    ) => {
      const columns = CLICKDUMMY_TABLE_COLUMNS[block.title] ?? ['Signal', 'Value', 'Detail']
      const rowsToRender = tableRows.length
        ? tableRows
        : emptyLabels.map((label) =>
            columns.map((_, columnIndex) => (columnIndex === 0 ? label : 'n/a'))
          )
      return (
        <div data-visual-type="table">
          <Table
            density="compact"
            className={styles.noWrap}
            aria-label={block.title}
            data-visual-type="table"
          >
            <TableHeader>
              <TableRow>
                {columns.map((column) => (
                  <TableHead key={column}>{column}</TableHead>
                ))}
              </TableRow>
            </TableHeader>
            <TableBody>
              {rowsToRender.length ? (
                rowsToRender.map((tableRow, rowIndex) => (
                  <TableRow key={`${block.title}-${rowIndex}`}>
                    {columns.map((_, columnIndex) => (
                      <TableCell
                        key={`${rowIndex}-${columnIndex}`}
                        className={columnIndex === 0 ? styles.strong : styles.muted}
                      >
                        {tableRow[columnIndex] ?? 'n/a'}
                      </TableCell>
                    ))}
                  </TableRow>
                ))
              ) : (
                <TableRow>
                  <TableCell colSpan={columns.length}>
                    <Unavailable reason={unavailableReason} />
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </div>
      )
    }

    const renderRecentActivityEvents = () => {
      const events = eventStream?.events ?? []
      const eventRows = events.map((event) => [
        formatTimestamp(event.occurred_at),
        event.event_type,
        event.actor_type ?? 'n/a',
        event.surface ?? 'n/a',
        event.object_title ?? event.object_type ?? 'n/a',
        event.result ?? 'n/a',
        formatEventDuration(event),
        event.session_id ?? 'n/a',
      ])
      return (
        <div className={styles.stack} data-event-table>
          <div className={styles.filters}>
            <Input
              size="sm"
              leadingAdornment={<SaraIcon name="action.filterList" size="sm" decorative />}
              value={eventType}
              onChange={(event) => {
                setEventType(event.target.value)
                setEventCursor(undefined)
              }}
              placeholder="Filter event type"
              aria-label="Filter event type"
            />
            <Input
              size="sm"
              value={surface}
              onChange={(event) => {
                setSurface(event.target.value)
                setEventCursor(undefined)
              }}
              placeholder="Filter surface"
              aria-label="Filter surface"
            />
          </div>
          {renderTable(eventRows)}
          <div className={styles.between}>
            <span>
              {eventStream?.next_cursor
                ? 'More events are available for the current filters.'
                : 'No further page is advertised for the current filters.'}
            </span>
            {eventStream?.next_cursor ? (
              <Button
                variant="neutral"
                size="sm"
                onClick={() => setEventCursor(eventStream.next_cursor ?? undefined)}
              >
                Load next page
              </Button>
            ) : null}
          </div>
        </div>
      )
    }

    const renderRelationshipFlow = () => {
      const relationships = graphQuery.data?.graph.relationships ?? []
      if (!relationships.length) return null
      return (
        <div className={styles.rows} aria-label={`${block.title} flow`} data-visual-type="flow">
          {relationships.slice(0, 6).map((relationship) => (
            <div key={relationship.id} className={styles.flowRow}>
              <span className={styles.flowNode}>
                {formatLabel(relationship.source_object_type)}
              </span>
              <span className={styles.flowArrow} aria-hidden="true">
                {formatLabel(relationship.relationship_type)}
                <SaraIcon name="navigation.forward" size="sm" decorative />
              </span>
              <span className={styles.flowNode}>
                {formatLabel(relationship.target_object_type)}
              </span>
              <span className={styles.meta}>
                {Math.round(relationship.confidence * 100)}% confidence
              </span>
            </div>
          ))}
        </div>
      )
    }

    function renderUnavailableShell() {
      const labels =
        block.kind === 'chart' && rows.length
          ? rows.map((row) => row.label)
          : childLabels.length
            ? childLabels
            : ['Value']
      const reason = <p className={styles.meta}>{unavailableReason}</p>
      if (block.kind === 'table') {
        return (
          <div>
            {renderTable([], labels)}
            {reason}
          </div>
        )
      }
      if (block.kind === 'chart') {
        return (
          <figure
            aria-label={`${block.title} chart`}
            data-visual-type="chart"
            data-visual-state="unavailable"
            className={styles.group}
          >
            <div className={styles.chartEmpty} aria-hidden="true">
              {labels.map((label) => (
                <span key={label} className={styles.track} title={`${label}: n/a`} />
              ))}
            </div>
            <div className={styles.pair} aria-label={`${block.title} measures`}>
              {labels.map((label) => (
                <div key={label} className={styles.row}>
                  <span className={styles.strong}>{label}</span>
                  <span className={styles.muted}>n/a</span>
                </div>
              ))}
            </div>
            {reason}
          </figure>
        )
      }
      if (block.kind === 'timeline') {
        return (
          <ol
            className={styles.rows}
            aria-label={`${block.title} timeline`}
            data-visual-type="timeline"
            data-visual-state="unavailable"
          >
            {labels.map((label) => (
              <li key={label} className={styles.stream}>
                <span className={styles.dotQuiet} aria-hidden="true" />
                <span>
                  <span className={styles.strong}>{label}</span>
                  <span className={styles.mutedInline}>n/a</span>
                </span>
              </li>
            ))}
            <li className={styles.plain}>{reason}</li>
          </ol>
        )
      }
      if (block.kind === 'heat') {
        return (
          <div
            className={styles.group}
            data-visual-type="heatmap"
            data-visual-state="unavailable"
            role="grid"
            aria-label={`${block.title} heatmap`}
          >
            <div className={styles.heat} role="row">
              {labels.map((label) => (
                <span key={label} role="gridcell" className={styles.heatCell}>
                  <span>{label}</span>
                  <span>n/a</span>
                </span>
              ))}
            </div>
            {reason}
          </div>
        )
      }
      if (block.kind === 'bars') {
        return (
          <ol
            className={styles.stack}
            aria-label={`${block.title} bar chart`}
            data-visual-type="bars"
            data-visual-state="unavailable"
          >
            {labels.map((label) => (
              <li key={label}>
                <div className={styles.fact}>
                  <span className={styles.strong}>{label}</span>
                  <span>n/a</span>
                </div>
                <div className={styles.track} aria-hidden="true" />
              </li>
            ))}
            <li className={styles.plain}>{reason}</li>
          </ol>
        )
      }
      if (block.kind === 'funnel') {
        return (
          <ol
            className={styles.rows}
            aria-label={`${block.title} funnel`}
            data-visual-type="funnel"
            data-visual-state="unavailable"
          >
            {labels.map((label, index) => (
              <li key={label} className={styles.rows}>
                <div className={styles.fact}>
                  <span className={styles.strong}>{label}</span>
                  <span>n/a</span>
                </div>
                <div
                  className={styles.track}
                  style={{
                    width: `${100 - index * Math.min(12, 60 / Math.max(labels.length, 1))}%`,
                  }}
                  aria-hidden="true"
                />
              </li>
            ))}
            <li className={styles.plain}>{reason}</li>
          </ol>
        )
      }
      if (block.kind === 'flow') {
        return (
          <div
            className={styles.stack}
            aria-label={`${block.title} flow`}
            data-visual-type="flow"
            data-visual-state="unavailable"
          >
            {labels.map((label) => (
              <div key={label} className={styles.funnelStep}>
                <span className={styles.strong}>{label}</span>
                <span className={styles.muted}>n/a</span>
              </div>
            ))}
            {reason}
          </div>
        )
      }
      if (block.kind === 'paired') {
        return (
          <div className={styles.pair} data-visual-type="paired" data-visual-state="unavailable">
            {labels.map((label) => (
              <section key={label} className={styles.group}>
                <h3 className={styles.strong}>{label}</h3>
                <div className={styles.muted}>Planned: n/a · Actual: n/a</div>
              </section>
            ))}
            <div className={styles.full}>{reason}</div>
          </div>
        )
      }
      if (block.kind === 'actProg') {
        return (
          <div
            className={styles.pair}
            data-visual-type="activity-progress"
            data-visual-state="unavailable"
          >
            {labels.map((label) => (
              <div key={label} className={styles.row}>
                <span className={styles.strong}>{label}</span>
                <span className={styles.muted}>n/a</span>
              </div>
            ))}
            <div className={styles.full}>{reason}</div>
          </div>
        )
      }
      if (block.kind === 'stream' || block.kind === 'list')
        return (
          <ul
            className={styles.rows}
            aria-label={`${block.title} list`}
            data-visual-type={block.kind}
            data-visual-state="unavailable"
          >
            {labels.map((label) => (
              <li key={label} className={styles.row}>
                <span className={styles.strong}>{label}</span>
                <span className={styles.muted}>n/a</span>
              </li>
            ))}
            <li className={styles.plain}>{reason}</li>
          </ul>
        )
      return (
        <div className={styles.pair} data-visual-type={block.kind} data-visual-state="unavailable">
          {labels.map((label) => (
            <Metric key={label} label={label} value="n/a" />
          ))}
          <div className={styles.full}>{reason}</div>
        </div>
      )
    }

    const renderChart = () => {
      const chartRows = rows
      // A row counts as available when it carries a measurement, including a measured zero. Falling
      // back to the unavailable shell for an all-zero window would claim the days were not measured.
      // The `1` floor below keeps the scale usable when every measured value is zero.
      const availableValues = chartRows.flatMap((row) =>
        [row.chartValue, row.secondaryChartValue].filter(
          (value): value is number =>
            typeof value === 'number' && Number.isFinite(value) && value >= 0
        )
      )
      if (!availableValues.length) return renderUnavailableShell()
      const maxValue = Math.max(...availableValues, 1)
      return (
        <figure
          aria-label={`${block.title} chart`}
          data-visual-type="chart"
          data-chart-scale-max={maxValue}
          className={styles.stack}
        >
          <div className={styles.legend} aria-hidden="true">
            <span className={styles.legendItem} data-series="primary">
              Active
            </span>
            <span className={styles.legendItem} data-series="secondary">
              Idle
            </span>
          </div>
          <div className={styles.chart}>
            {chartRows.map((row) => (
              <div
                key={row.label}
                className={styles.chartGroup}
                title={`${row.label}: ${row.value}`}
              >
                {typeof row.chartValue === 'number' && Number.isFinite(row.chartValue) ? (
                  <span
                    className={styles.chartBar}
                    data-series="primary"
                    style={{
                      height: `${Math.max(4, Math.round((row.chartValue / maxValue) * 100))}%`,
                    }}
                    aria-hidden="true"
                  />
                ) : (
                  <span className={styles.meta}>n/a</span>
                )}
                {typeof row.secondaryChartValue === 'number' &&
                Number.isFinite(row.secondaryChartValue) ? (
                  <span
                    className={styles.chartBar}
                    data-series="secondary"
                    style={{
                      height: `${Math.max(4, Math.round((row.secondaryChartValue / maxValue) * 100))}%`,
                    }}
                    aria-hidden="true"
                  />
                ) : null}
              </div>
            ))}
          </div>
          <div data-chart-summary>
            <Table
              density="compact"
              className={styles.noWrap}
              aria-label={`${block.title} daily values`}
            >
              <TableHeader>
                <TableRow>
                  <TableHead>Day</TableHead>
                  <TableHead>Active</TableHead>
                  <TableHead>Idle</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {chartRows.map((row) => (
                  <TableRow key={row.label}>
                    <TableHead scope="row">{row.label}</TableHead>
                    <TableCell className={styles.muted}>{row.value}</TableCell>
                    <TableCell className={styles.muted}>
                      {typeof row.secondaryChartValue === 'number' &&
                      Number.isFinite(row.secondaryChartValue)
                        ? formatDuration(row.secondaryChartValue)
                        : 'n/a'}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        </figure>
      )
    }

    const renderWorkStream = () => {
      const newestItems = [...recents]
        .sort((left, right) => {
          const leftTime = left.last_opened_at
            ? Date.parse(left.last_opened_at)
            : Number.NEGATIVE_INFINITY
          const rightTime = right.last_opened_at
            ? Date.parse(right.last_opened_at)
            : Number.NEGATIVE_INFINITY
          return rightTime - leftTime
        })
        .slice(0, 8)
      const streamItems = newestItems.sort((left, right) => {
        const leftTime = left.last_opened_at
          ? Date.parse(left.last_opened_at)
          : Number.NEGATIVE_INFINITY
        const rightTime = right.last_opened_at
          ? Date.parse(right.last_opened_at)
          : Number.NEGATIVE_INFINITY
        return leftTime - rightTime
      })
      if (!streamItems.length) return renderUnavailableShell()
      return (
        <ol className={styles.rows} aria-label="Work stream" data-visual-type="stream">
          {streamItems.slice(0, 8).map((item, index) => (
            <li key={`${item.object_id}-${item.last_opened_at ?? index}`} className={styles.stream}>
              <span className={styles.dot} aria-hidden="true" />
              <span className={styles.grow}>
                <time className={styles.meta} dateTime={item.last_opened_at ?? undefined}>
                  {formatTimestamp(item.last_opened_at)}
                </time>
                <span className={styles.strongBlock}>{item.title}</span>
                <span className={styles.metaBlock}>{formatLabel(item.object_type)}</span>
              </span>
            </li>
          ))}
        </ol>
      )
    }

    const renderActivityProgress = () => (
      <div className={styles.kpis} data-visual-type="activity-progress">
        {renderedRows.map((row) => (
          <Metric key={row.label} label={row.label} value={row.value} detail={row.detail} />
        ))}
      </div>
    )

    const renderNeedsAttention = () => (
      <div className={styles.stack} data-visual-type="attention">
        <div className={styles.kpis} data-attention-metrics>
          {renderedRows.map((row) => (
            <Metric key={row.label} label={row.label} value={row.value} detail={row.detail} />
          ))}
        </div>
        <section className={styles.group} aria-label="Needs attention items" data-attention-items>
          <h3 className={styles.strong}>Attention items</h3>
          <ul className={styles.rows} aria-label="Needs attention item slots">
            {childLabels.slice(6).map((_, index) => {
              const label = `Attention item ${index + 1}`
              return (
                <li key={label} className={styles.row}>
                  <span className={styles.strong}>{label}</span>
                  <span className={styles.muted}>n/a</span>
                </li>
              )
            })}
          </ul>
          <p className={styles.meta}>
            Attention item rows are not returned by the authorized contract.
          </p>
        </section>
      </div>
    )

    const renderBars = () => {
      if (!renderedRows.length) return renderUnavailableShell()
      const numericValues = renderedRows
        .map((row) => Number.parseFloat(row.value.replace(/[^\d.-]/g, '')))
        .filter(Number.isFinite)
      const maxValue = Math.max(...numericValues, 1)
      return (
        <ol
          className={styles.stack}
          aria-label={`${block.title} bar chart`}
          data-visual-type="bars"
        >
          {renderedRows.map((row) => {
            const numericValue = Number.parseFloat(row.value.replace(/[^\d.-]/g, ''))
            const width =
              block.title === 'Surface time' || !Number.isFinite(numericValue)
                ? 0
                : Math.round((numericValue / maxValue) * 100)
            return (
              <li key={row.label}>
                <div className={styles.fact}>
                  <span className={styles.strong}>{row.label}</span>
                  <span>{row.value}</span>
                </div>
                <div className={styles.track} aria-hidden="true">
                  <span className={styles.trackFill} style={{ width: `${width}%` }} />
                </div>
                {row.detail ? <div className={styles.meta}>{row.detail}</div> : null}
              </li>
            )
          })}
        </ol>
      )
    }

    const renderSupportLevel = () => (
      <div className={styles.stack}>
        <ol
          className={styles.stack}
          aria-label="Support level distribution"
          data-visual-type="bars"
          data-visual-state="unavailable"
        >
          {childLabels.map((label) => (
            <li key={label}>
              <div className={styles.fact}>
                <span className={styles.strong}>{label}</span>
                <span>n/a</span>
              </div>
              <div className={styles.track} aria-hidden="true" />
            </li>
          ))}
        </ol>
        <p className={styles.meta}>
          Support-level bucket counts are not returned by the authorized contract.
        </p>
        <section aria-label="Authorized support-level task rows" className={styles.group}>
          <h3 className={styles.strong}>Authorized task rows</h3>
          {rows.length ? (
            <ul className={styles.rows}>
              {rows.map((row) => (
                <li key={row.label} className={styles.row}>
                  <span className={styles.strong}>{row.label}</span>
                  <span>Level {row.value}</span>
                  {row.detail ? <span className={styles.metaLine}>{row.detail}</span> : null}
                </li>
              ))}
            </ul>
          ) : (
            <div>
              <Unavailable reason="No authorized support-level task rows are available." />
            </div>
          )}
        </section>
      </div>
    )

    const renderWarnings = () => (
      <div className={styles.stack}>
        <ul
          className={styles.rows}
          role="list"
          aria-label={`${block.title} warnings`}
          data-visual-type="warnings"
          data-visual-state="partial"
        >
          {childLabels.map((label) => (
            <li key={label} className={styles.warnRow}>
              <span className={styles.strong}>{label}</span>
              <span className={styles.mutedInline}>n/a</span>
            </li>
          ))}
        </ul>
        <section aria-label="Available quality counters" className={styles.group}>
          <h3 className={styles.strong}>Available quality counters</h3>
          <div className={styles.pair}>
            {rows.map((row) => (
              <Metric key={row.label} label={row.label} value={row.value} detail={row.detail} />
            ))}
          </div>
        </section>
      </div>
    )

    const renderTimeline = () =>
      rows.length ? (
        <ol
          className={styles.rows}
          aria-label={`${block.title} timeline`}
          data-visual-type="timeline"
        >
          {rows.map((row) => (
            <li key={row.label} className={styles.stream}>
              <span className={styles.dot} aria-hidden="true" />
              <span className={styles.grow}>
                <span className={styles.strong}>{row.label}</span>
                <span className={styles.mutedInline}>{row.value}</span>
                {row.detail ? <span className={styles.metaBlock}>{row.detail}</span> : null}
              </span>
            </li>
          ))}
        </ol>
      ) : (
        renderUnavailableShell()
      )

    const renderRelationshipsTable = () =>
      renderTable(
        (graphQuery.data?.graph.relationships ?? []).map((relationship) => [
          `${relationship.source_object_type}:${relationship.source_object_id}`,
          relationship.relationship_type,
          `${relationship.target_object_type}:${relationship.target_object_id}`,
          `${Math.round(relationship.confidence * 100)}%`,
          relationship.confirmed_by_user ? 'yes' : 'no',
        ])
      )

    const renderContent = () => {
      if (block.title === 'Recent activity events') return renderRecentActivityEvents()
      if (block.status === 'na') return renderUnavailableShell()
      if (block.title === 'Work stream') return renderWorkStream()
      if (block.title === 'Activity → Progress') return renderActivityProgress()
      if (block.title === 'Needs attention') return renderNeedsAttention()
      if (block.title === 'Support level') return renderSupportLevel()
      if (!rows.length) return renderUnavailableShell()
      if (block.kind === 'table')
        return block.title === 'Relationships'
          ? renderRelationshipsTable()
          : renderTable(renderedRows.map((row) => [row.label, row.value, row.detail ?? 'n/a']))
      if (block.kind === 'chart') return renderChart()
      if (block.kind === 'bars') return renderBars()
      if (block.kind === 'timeline') return renderTimeline()
      if (block.kind === 'flow') return renderRelationshipFlow() ?? renderUnavailableShell()
      if (block.kind === 'paired')
        return (
          <div className={styles.pair} data-visual-type="paired">
            {['Planned / source', 'Actual / destination'].map((label, index) => (
              <section key={label} className={styles.group}>
                <h3 className={styles.strong}>{label}</h3>
                <div>
                  <Metric
                    label={rows[index]?.label ?? 'n/a'}
                    value={rows[index]?.value ?? 'n/a'}
                    detail={rows[index]?.detail}
                  />
                </div>
              </section>
            ))}
          </div>
        )
      if (block.kind === 'actProg') return renderActivityProgress()
      if (block.kind === 'attn') return renderNeedsAttention()
      if (block.kind === 'warns') return renderWarnings()
      if (block.kind === 'kpis')
        return (
          <div className={styles.pair} data-visual-type="kpis">
            {renderedRows.map((row) => (
              <Metric key={row.label} label={row.label} value={row.value} detail={row.detail} />
            ))}
          </div>
        )
      return (
        <div
          className={styles.rows}
          role="list"
          aria-label={block.title}
          data-visual-type={block.kind}
        >
          {renderedRows.map((row) => (
            <div key={row.label} className={styles.rowWrap} role="listitem">
              <span className={styles.strong}>{row.label}</span>
              <span className={styles.muted}>{row.value}</span>
              {row.detail ? <span className={styles.metaLine}>{row.detail}</span> : null}
            </div>
          ))}
        </div>
      )
    }

    return (
      <PanelCard
        size="lg"
        key={block.title}
        data-clickdummy-kind={block.kind}
        data-clickdummy-layout={layout}
        data-clickdummy-child-count={childLabels.length}
        data-clickdummy-children={childLabels.join('|')}
        className={layout === 'wide' ? styles.blockWide : undefined}
        title={block.title}
        description={block.description}
      >
        {block.title === 'Top objects' ? (
          <div className={styles.controls} role="group" aria-label="Top objects sort controls">
            <span className={styles.label}>Sort</span>
            {['Active', 'View', 'Opens', 'Sessions'].map((sort) => (
              <Button
                variant="neutral"
                size="sm"
                key={sort}
                disabled
                aria-describedby="top-objects-sort-help"
              >
                {sort}
              </Button>
            ))}
            <span id="top-objects-sort-help" className={styles.controlsHelp}>
              Sorting is unavailable because no authorized object-ranking aggregate is returned.
            </span>
          </div>
        ) : null}
        {block.title === 'Graph' || block.title === 'Object graph' ? (
          <div className={styles.controls} role="group" aria-label="Graph mode controls">
            <span className={styles.label}>Mode</span>
            <Button
              variant="neutral"
              size="sm"
              disabled
              aria-describedby="graph-mode-help"
            >
              Canonical
            </Button>
            <Button
              variant="neutral"
              size="sm"
              disabled
              aria-describedby="graph-mode-help"
            >
              Activity
            </Button>
            <span id="graph-mode-help" className={styles.controlsHelp}>
              Graph mode is fixed to the authorized relationship source; alternate modes are
              unavailable.
            </span>
          </div>
        ) : null}
        {renderContent()}
      </PanelCard>
    )
  }

  return (
    <DashboardFrame
      trail="Operations / Activity Overview"
      title="Activity Overview"
      description="A parallel, data-backed view of workspace activity. Unsupported or unreliable insights remain explicit rather than being inferred."
      actions={
        <>
          <Button
            variant="neutral"
            size="sm"
            disabled
            title="Previous-period data is not available"
          >
            Compare previous period: n/a
          </Button>
          <Button
            variant="neutral"
            size="sm"
            leadingIcon="action.download"
            disabled
            title="Export contract is not available"
          >
            Export: n/a
          </Button>
          <Button
            variant="neutral"
            size="sm"
            leadingIcon="action.refresh"
            onClick={() => void refresh()}
            loading={refreshing}
          >
            Refresh
          </Button>
        </>
      }
      navigation={
        <div className={styles.badges}>
          <Badge size="xs" icon={false}>
            Workspace Pulse · rolling 30 × 24h
          </Badge>
          <Badge size="xs" icon={false}>
            Daily metrics · authenticated user · UTC date rows
          </Badge>
          <Badge size="xs" icon={false}>
            Comparison: n/a
          </Badge>
        </div>
      }
    >
      {diagnosticsAccessDenied ? (
        <Alert tone="info">
          <AlertDescription>
            Workspace Pulse, Quality, and Events require the workspace.runtime_diagnostics.read
            capability. Authenticated-user daily metrics, recents, object behavior, and support data
            remain independently scoped and are shown only when their own requests succeed.
          </AlertDescription>
        </Alert>
      ) : errors.length ? (
        <Alert tone="info">
          <AlertDescription>
            Some data sources are unavailable. Cards below identify unavailable projections and do
            not substitute zeroes. {errors.length} source{errors.length === 1 ? '' : 's'} failed.
          </AlertDescription>
        </Alert>
      ) : null}

      {hasAnyLoading && !pulse && !diagnostics && !support && !recents.length ? (
        <div className={styles.tiles} role="status" aria-label="Loading Activity Overview">
          {Array.from({ length: 4 }, (_, index) => (
            <Skeleton size="lg" key={index} />
          ))}
        </div>
      ) : null}

      <Tabs
        value={activeTab}
        onValueChange={(value) => setActiveTab(value as (typeof TABS)[number][0])}
      >
        <TabsList>
          {TABS.map(([value, label]) => (
            <TabsTrigger key={value} value={value}>
              {label}
            </TabsTrigger>
          ))}
        </TabsList>

        <div className={styles.scopeBar} aria-label="Activity Overview scope controls">
          <span className={styles.label}>Scope</span>
          <Button
            variant="neutral"
            size="sm"
            disabled
            aria-label="User scope"
            title="Authenticated-user scope applies to daily metrics and permissions; other cards disclose their own source scope"
          >
            User: authenticated user (daily only)
          </Button>
          <Button
            variant="neutral"
            size="sm"
            disabled
            aria-label="Hat scope"
            title="Hat scope is not available in the current contract"
          >
            Hat: n/a
          </Button>
          <Button
            variant="neutral"
            size="sm"
            disabled
            aria-label="Period scope"
            title="Workspace Pulse uses a rolling 30 × 24-hour event window; daily metrics use inclusive UTC date rows"
          >
            Pulse: rolling 30 × 24h
          </Button>
          <Button
            variant="neutral"
            size="sm"
            disabled
            aria-label="Filters"
            aria-describedby="scope-controls-help"
          >
            Filters: n/a
          </Button>
          <span id="scope-controls-help" className={styles.meta}>
            Daily metrics and permissions are authenticated-user scoped; Workspace Pulse is
            workspace-scoped; support is tenant-scoped; filter controls are unavailable.
          </span>
        </div>

        <TabsContent value="overview" className={styles.tabPanel}>
          <div
            className={styles.blockGrid}
            aria-label="Overview content blocks"
            data-content-block-panel="overview"
            data-content-grid="responsive"
            data-mobile-layout="stacked"
          >
            {CLICKDUMMY_BLOCKS.overview.map(renderClickdummyBlock)}
          </div>
          <div className={styles.tiles}>
            <PanelCard
              size="lg"
              title="Activity window"
              description="Workspace event window · rolling 30 × 24 hours"
            >
              <div className={styles.pair}>
                <Metric label="Events" value={formatNumber(pulse?.activity.event_count)} />
                <Metric
                  label="Active users"
                  value={formatNumber(pulse?.activity.active_user_count)}
                />
                <Metric
                  label="Active days"
                  value={formatNumber(pulse?.activity.active_day_count)}
                />
                <Metric label="Objects" value={formatNumber(pulse?.activity.unique_object_count)} />
              </div>
            </PanelCard>
            <PanelCard
              size="lg"
              title="Current backlog"
              description="Measured from current task rows"
            >
              <div className={styles.pair}>
                <Metric label="Open" value={formatNumber(pulse?.backlog.open_count)} />
                <Metric label="Overdue" value={formatNumber(pulse?.backlog.overdue_count)} />
                <Metric label="Blocked" value={formatNumber(pulse?.backlog.blocked_count)} />
                <Metric
                  label="Stale"
                  value={formatNumber(pulse?.backlog.stale.count)}
                  detail="No canonical predicate"
                />
              </div>
            </PanelCard>
            <PanelCard size="lg" title="Support signal" description="Current support projection">
              <div className={styles.pair}>
                <Metric
                  label="Needs support"
                  value={formatNumber(pulse?.friction_support.tasks_needing_support)}
                />
                <Metric
                  label="Elevated"
                  value={formatNumber(pulse?.friction_support.elevated_support_count)}
                />
                <Metric
                  label="Common reason"
                  value={formatLabel(pulse?.friction_support.most_common_friction_reason)}
                />
                <Metric label="Freshness" value={formatLabel(pulse?.freshness.state)} />
              </div>
            </PanelCard>
            <PanelCard size="lg" title="Coverage" description="Source and freshness caveats">
              <div className={styles.stack}>
                <div className={styles.fact}>
                  <span>Window</span>
                  <span>{pulse ? `${pulse.window.days} days` : 'n/a'}</span>
                </div>
                <div className={styles.fact}>
                  <span>Measured</span>
                  <span>{formatTimestamp(pulse?.as_of)}</span>
                </div>
                <div className={styles.fact}>
                  <span>Coverage</span>
                  <span>{formatLabel(pulse?.coverage.state)}</span>
                </div>
                <div className={styles.fact}>
                  <span>Daily projection</span>
                  <span>{formatLabel(pulse?.coverage.sources.daily_projection)}</span>
                </div>
                {pulse?.coverage.state === 'partial' ? (
                  <div className={styles.group}>
                    <div className={styles.strong}>Coverage limitations</div>
                    {Array.isArray(coverageLimitations) && coverageLimitations.length ? (
                      <ul className={styles.bullets}>
                        {coverageLimitations.map((limitation) => (
                          <li key={limitation}>{limitation}</li>
                        ))}
                      </ul>
                    ) : coverageLimitations ? (
                      <StateNotice kind="empty" message="No limitations were returned." />
                    ) : (
                      <div className={styles.muted}>Unknown — limitations were not returned.</div>
                    )}
                  </div>
                ) : null}
              </div>
            </PanelCard>
          </div>
          <PanelCard
            size="lg"
            title="Authorized destinations"
            description="Links supplied by the current API scope"
          >
            {pulse?.links.length ? (
              <div className={styles.pair}>
                {pulse.links.map((link) => (
                  <Link
                    key={`${link.object_type}:${link.object_id}`}
                    href={link.href}
                    className={styles.rowLink}
                  >
                    <span>
                      <span className={styles.strong}>{link.title}</span>
                      <span className={styles.mutedInline}>{formatLabel(link.object_type)}</span>
                    </span>
                    <SaraIcon name="navigation.external" size="md" decorative />
                  </Link>
                ))}
              </div>
            ) : (
              <Unavailable reason="No authorized destination links are available in this window." />
            )}
          </PanelCard>
        </TabsContent>

        <TabsContent value="time" className={styles.tabPanel}>
          <div
            className={styles.blockGrid}
            aria-label="Time content blocks"
            data-content-block-panel="time"
            data-content-grid="responsive"
            data-mobile-layout="stacked"
          >
            {CLICKDUMMY_BLOCKS.time.map(renderClickdummyBlock)}
          </div>
          <PanelCard
            size="lg"
            title="Time and sessions"
            description="Daily projection totals for the authenticated user; requested over a rolling 30-day UTC interval and returned as inclusive date rows (up to 31 UTC date buckets), not a workspace-wide historical estimate. An unavailable duration field is shown as n/a; a measured zero is shown as a zero."
          >
            <QueryNotice
              loading={dailyQuery.isLoading}
              error={dailyQuery.error}
              label="Daily metrics"
            />
            {dailyQuery.data?.length ? (
              <div className={styles.tiles}>
                <Metric
                  label="Sessions (period total)"
                  value="n/a"
                  detail="No backend period total is supplied."
                />
                <Metric
                  label="Visible duration (period total)"
                  value="n/a"
                  detail="Per-day rows are shown below."
                />
                <Metric
                  label="Active time (period total)"
                  value="n/a"
                  detail="Per-day rows are shown below."
                />
                <Metric
                  label="Idle time (period total)"
                  value="n/a"
                  detail="Per-day rows are shown below."
                />
                <Metric
                  label="Active ratio"
                  value="n/a"
                  detail="No backend period ratio is supplied; not derived in the UI."
                />
                <Metric
                  label="Surface opens (period total)"
                  value="n/a"
                  detail="Per-day counts are shown in the daily rows."
                />
                <Metric
                  label="Distinct objects touched (period total)"
                  value="n/a"
                  detail="No window-distinct total is supplied by the API."
                />
                <Metric
                  label="Daily metric rows"
                  value={formatNumber(daily.length)}
                  detail="Returned rows; not an active-day predicate"
                />
              </div>
            ) : !dailyQuery.isLoading && !dailyQuery.error ? (
              <Unavailable reason="The daily projection has no available rows for this scope." />
            ) : null}
          </PanelCard>
          <PanelCard size="lg" title="Previous-period trend">
            <Unavailable reason="No previous-period comparison contract exists." />
          </PanelCard>
          <PanelCard
            size="lg"
            title="Daily timeline"
            description="Authenticated-user daily metric rows; this is not a workspace event timeline. An unavailable duration field is shown as n/a; a measured zero is shown as a zero."
          >
            {daily.length ? (
              <Table density="compact" className={styles.noWrap}>
                <TableHeader>
                  <TableRow>
                    <TableHead>Metric date</TableHead>
                    <TableHead>Sessions</TableHead>
                    <TableHead>Visible duration</TableHead>
                    <TableHead>Active time</TableHead>
                    <TableHead>Idle time</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {daily.map((metric) => (
                    <TableRow key={metric.id}>
                      <TableCell className={styles.strong}>{metric.metric_date}</TableCell>
                      <TableCell>{formatNumber(metric.session_count)}</TableCell>
                      <TableCell>{formatDuration(metric.total_duration_ms)}</TableCell>
                      <TableCell>{formatDuration(metric.total_active_ms)}</TableCell>
                      <TableCell>{formatDuration(metric.total_idle_ms)}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            ) : (
              <Unavailable reason="No authenticated-user daily rows are available for this scope." />
            )}
          </PanelCard>
        </TabsContent>

        <TabsContent value="navigation" className={styles.tabPanel}>
          <div
            className={styles.blockGrid}
            aria-label="Navigation content blocks"
            data-content-block-panel="navigation"
            data-content-grid="responsive"
            data-mobile-layout="stacked"
          >
            {CLICKDUMMY_BLOCKS.navigation.map(renderClickdummyBlock)}
          </div>
          <PanelCard
            size="lg"
            title="Diagnostic event evidence"
            description="Unfiltered diagnostic event feed with no period filter; newest returned rows, not navigation-only evidence."
          >
            {diagnostics?.events.length ? (
              <Table density="compact" className={styles.noWrap}>
                <TableHeader>
                  <TableRow>
                    <TableHead>Route</TableHead>
                    <TableHead>Surface</TableHead>
                    <TableHead>Entry</TableHead>
                    <TableHead>Event type</TableHead>
                    <TableHead>Object</TableHead>
                    <TableHead>Reported duration</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {newestFirst(diagnostics.events)
                    .slice(0, 12)
                    .map((event) => (
                      <TableRow key={event.id}>
                        <TableCell>{event.route ?? 'n/a'}</TableCell>
                        <TableCell>{event.surface ?? 'n/a'}</TableCell>
                        <TableCell>{event.entry_point ?? 'n/a'}</TableCell>
                        <TableCell>{event.event_type}</TableCell>
                        <TableCell>{event.object_type ?? 'n/a'}</TableCell>
                        <TableCell>{formatEventDuration(event)}</TableCell>
                      </TableRow>
                    ))}
                </TableBody>
              </Table>
            ) : (
              <Unavailable reason="No authorized diagnostic event rows are available." />
            )}
          </PanelCard>
          <PanelCard size="lg" title="Journey completion">
            <Unavailable reason="A reliable journey/session sequence aggregate is not provided by the current API." />
          </PanelCard>
        </TabsContent>

        <TabsContent value="objects" className={styles.tabPanel}>
          <div
            className={styles.blockGrid}
            aria-label="Objects content blocks"
            data-content-block-panel="objects"
            data-content-grid="responsive"
            data-mobile-layout="stacked"
          >
            {CLICKDUMMY_BLOCKS.objects.map(renderClickdummyBlock)}
          </div>
          <div className={styles.columns}>
            <PanelCard
              size="lg"
              title="Recent objects"
              description="Authenticated-user recent destinations; API result scope is not period-bounded"
            >
              <QueryNotice
                loading={recentsQuery.isLoading}
                error={recentsQuery.error}
                label="Recent objects"
              />
              {recents.length ? (
                <div className={styles.edgeRows}>
                  {recents.map((item) => (
                    <ListRow
                      key={`${item.object_type}:${item.object_id}`}
                      selected={activeObject?.object_id === item.object_id}
                      onClick={() => setSelectedObject(item)}
                      title={item.title}
                      meta={`${formatLabel(item.object_type)} · ${formatTimestamp(item.last_opened_at)}`}
                    />
                  ))}
                </div>
              ) : !recentsQuery.isLoading && !recentsQuery.error ? (
                <Unavailable reason="No recent objects are available." />
              ) : null}
            </PanelCard>
            <PanelCard
              size="lg"
              title="Selected object profile"
              description={
                activeObject
                  ? `${activeObject.title} · ${formatLabel(activeObject.object_type)}`
                  : 'Select a recent object'
              }
            >
              {!activeObject ? (
                <Unavailable reason="No object is selected." />
              ) : objectBehaviorQuery.isLoading ? (
                <QueryNotice loading error={null} label="Object profile" />
              ) : objectBehaviorQuery.error ? (
                <Unavailable reason="Object behavior is unavailable for this scope." />
              ) : objectBehaviorQuery.data ? (
                <div className={styles.pair}>
                  <Metric
                    label="Open count"
                    value={formatNumber(objectBehaviorQuery.data.open_count)}
                  />
                  <Metric
                    label="Active time"
                    value={formatDuration(objectBehaviorQuery.data.total_active_duration_ms)}
                  />
                  <Metric
                    label="Recommended support level"
                    value={formatNumber(objectBehaviorQuery.data.recommended_support_level)}
                  />
                  <Metric
                    label="Status"
                    value={formatLabel(objectBehaviorQuery.data.current_status)}
                  />
                  <Metric
                    label="Friction"
                    value={formatLabel(objectBehaviorQuery.data.known_friction_reason)}
                  />
                </div>
              ) : (
                <Unavailable reason="No object behavior projection is available." />
              )}
              {activeObject ? (
                <Button
                  variant="neutral"
                  size="sm"
                  leadingIcon="navigation.external"
                  onClick={() => setDrillOpen(true)}
                >
                  Open detail
                </Button>
              ) : null}
            </PanelCard>
          </div>
        </TabsContent>

        <TabsContent value="tasks" className={styles.tabPanel}>
          <div
            className={styles.blockGrid}
            aria-label="Tasks content blocks"
            data-content-block-panel="tasks"
            data-content-grid="responsive"
            data-mobile-layout="stacked"
          >
            {CLICKDUMMY_BLOCKS.tasks.map(renderClickdummyBlock)}
          </div>
          <PanelCard
            size="lg"
            title="Task state"
            description="Current task rows and current support projection; historical backlog is not reconstructed."
          >
            <div className={styles.kpis}>
              <Metric label="Open" value={formatNumber(pulse?.backlog.open_count)} />
              <Metric label="Overdue" value={formatNumber(pulse?.backlog.overdue_count)} />
              <Metric label="Blocked" value={formatNumber(pulse?.backlog.blocked_count)} />
            </div>
          </PanelCard>
          <PanelCard size="lg" title="Historical task funnel">
            <Unavailable reason="Historical backlog snapshots and cycle-time distributions are not materialized." />
          </PanelCard>
        </TabsContent>

        <TabsContent value="sprints" className={styles.tabPanel}>
          <div
            className={styles.blockGrid}
            aria-label="Sprints content blocks"
            data-content-block-panel="sprints"
            data-content-grid="responsive"
            data-mobile-layout="stacked"
          >
            {CLICKDUMMY_BLOCKS.sprints.map(renderClickdummyBlock)}
          </div>
          <PanelCard
            size="lg"
            title="Sprint activity"
            description="Workspace Pulse and authenticated-user daily projections are separate scopes; their counters must not be compared directly. Sprint duration fields are daily metadata sums, not deduplicated sprint outcome durations."
          >
            <div className={styles.columns}>
              <section aria-labelledby="sprint-workspace-scope">
                <h3 id="sprint-workspace-scope" className={styles.strong}>
                  Workspace Pulse · event window
                </h3>
                <div className={styles.pair}>
                  <Metric
                    label="Sprints started"
                    value={formatNumber(pulse?.activity.sprint_started_count)}
                    detail="Workspace-wide event count"
                  />
                  <Metric
                    label="Sprints completed"
                    value={formatNumber(pulse?.activity.sprint_completed_count)}
                    detail="Workspace-wide event count"
                  />
                </div>
              </section>
              <section aria-labelledby="sprint-user-scope">
                <h3 id="sprint-user-scope" className={styles.strong}>
                  Authenticated user · daily projection
                </h3>
                <div className={styles.pair}>
                  <Metric
                    label="Planned minutes (period)"
                    value="n/a"
                    detail="No backend period plan total is supplied; daily metadata is not rolled up in the UI."
                  />
                  <Metric
                    label="Actual duration (period)"
                    value="n/a"
                    detail="No backend period outcome duration is supplied; daily metadata is not rolled up in the UI."
                  />
                </div>
              </section>
            </div>
          </PanelCard>
          <PanelCard size="lg" title="Sprint outcome breakdown">
            <Unavailable reason="A complete historical sprint table aggregate is not exposed for this view." />
          </PanelCard>
        </TabsContent>

        <TabsContent value="support" className={styles.tabPanel}>
          <div
            className={styles.blockGrid}
            aria-label="Support content blocks"
            data-content-block-panel="support"
            data-content-grid="responsive"
            data-mobile-layout="stacked"
          >
            {CLICKDUMMY_BLOCKS.support.map(renderClickdummyBlock)}
          </div>
          <PanelCard
            size="lg"
            title="Support and friction"
            description="Tenant-scoped task support recommendations and recorded friction; not authenticated-user-only data."
          >
            <div className={styles.kpis}>
              <Metric
                label="Needs support"
                value={formatNumber(
                  support?.summary.tasks_needing_support ??
                    pulse?.friction_support.tasks_needing_support
                )}
              />
              <Metric
                label="Elevated"
                value={formatNumber(
                  support?.summary.elevated_support_count ??
                    pulse?.friction_support.elevated_support_count
                )}
              />
              <Metric
                label="Common reason"
                value={formatLabel(
                  support?.summary.most_common_friction_reason ??
                    pulse?.friction_support.most_common_friction_reason
                )}
              />
            </div>
            {support?.items.length ? (
              <div className={styles.rows}>
                {support.items.map((item) => (
                  <Link key={item.object_id} href={item.href} className={styles.rowLink}>
                    <span>
                      <span className={styles.strong}>{item.title}</span>
                      <span className={styles.mutedInline}>{item.friction_reason ?? 'n/a'}</span>
                    </span>
                    <Badge
                      size="xs"
                      tone={item.support_level >= 4 ? 'danger' : 'neutral'}
                      icon={item.support_level >= 4 ? 'status.danger' : false}
                    >
                      Level {item.support_level}
                    </Badge>
                  </Link>
                ))}
              </div>
            ) : (
              <div>
                <Unavailable reason="No support-level task items are available." />
              </div>
            )}
          </PanelCard>
        </TabsContent>

        <TabsContent value="sara-ai" className={styles.tabPanel}>
          <div
            className={styles.blockGrid}
            aria-label="SARA / AI content blocks"
            data-content-block-panel="sara-ai"
            data-content-grid="responsive"
            data-mobile-layout="stacked"
          >
            {CLICKDUMMY_BLOCKS['sara-ai'].map(renderClickdummyBlock)}
          </div>
          <PanelCard
            size="lg"
            title="SARA and automation signals"
            description="Workspace Pulse and authenticated-user daily projections are separate scopes; their counters must not be compared directly."
          >
            <div className={styles.columns}>
              <section aria-labelledby="sara-workspace-scope">
                <h3 id="sara-workspace-scope" className={styles.strong}>
                  Workspace Pulse · event window
                </h3>
                <div className={styles.pair}>
                  <Metric
                    label="Suggestions generated"
                    value={formatNumber(pulse?.activity.suggestion_generated_count)}
                    detail="Workspace-wide event count"
                  />
                  <Metric
                    label="Suggestions accepted"
                    value={formatNumber(pulse?.activity.suggestion_accepted_count)}
                    detail="Workspace-wide event count"
                  />
                </div>
              </section>
              <section aria-labelledby="sara-user-scope">
                <h3 id="sara-user-scope" className={styles.strong}>
                  Authenticated user · daily projection
                </h3>
                <div className={styles.pair}>
                  <Metric
                    label="Permission requests"
                    value="n/a"
                    detail="No authenticated-user period total is supplied; per-day rows are not rolled up in the UI."
                  />
                  <Metric
                    label="Tool completions"
                    value="n/a"
                    detail="No authenticated-user period total is supplied; per-day rows are not rolled up in the UI."
                  />
                </div>
              </section>
            </div>
          </PanelCard>
          <PanelCard size="lg" title="Model and token analytics">
            <Unavailable reason="Provider, model, token, and cost attribution are not part of this Activity Overview contract." />
          </PanelCard>
        </TabsContent>

        <TabsContent value="relationships" className={styles.tabPanel}>
          <div
            className={styles.blockGrid}
            aria-label="Relationships content blocks"
            data-content-block-panel="relationships"
            data-content-grid="responsive"
            data-mobile-layout="stacked"
          >
            {CLICKDUMMY_BLOCKS.relationships.map(renderClickdummyBlock)}
          </div>
          <PanelCard
            size="lg"
            title="Object relationships"
            description="Live relationship graph for the selected authorized object."
          >
            {!activeObject ? (
              <Unavailable reason="Select an object in the Objects tab to inspect its graph." />
            ) : graphQuery.isLoading ? (
              <QueryNotice loading error={null} label="Object graph" />
            ) : graphQuery.error ? (
              <Unavailable reason="The object graph is unavailable for this scope." />
            ) : graphQuery.data?.graph.relationships.length ? (
              <div className={styles.rows}>
                {graphQuery.data.graph.relationships.map((relationship) => (
                  <div key={relationship.id} className={styles.blockRow}>
                    <div className={styles.between}>
                      <span className={styles.inline}>
                        <SaraIcon
                          name="action.branch"
                          size="md"
                          decorative
                          className={styles.muted}
                        />
                        {relationshipLabel(relationship)}
                      </span>
                      <span className={styles.meta}>
                        confidence {Math.round(relationship.confidence * 100)}% ·{' '}
                        {formatLabel(relationship.source)}
                      </span>
                    </div>
                    <div className={styles.metaPair}>
                      <span>From: {relationship.source_object_id}</span>
                      <span>To: {relationship.target_object_id}</span>
                      <span>
                        Confirmed by user: {relationship.confirmed_by_user ? 'yes' : 'no'}
                      </span>
                      <span>Relationship ID: {relationship.id}</span>
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <Unavailable reason="No active relationships are available for the selected object." />
            )}
          </PanelCard>
        </TabsContent>

        <TabsContent value="context" className={styles.tabPanel}>
          <div
            className={styles.blockGrid}
            aria-label="Context content blocks"
            data-content-block-panel="context"
            data-content-grid="responsive"
            data-mobile-layout="stacked"
          >
            {CLICKDUMMY_BLOCKS.context.map(renderClickdummyBlock)}
          </div>
          <PanelCard
            size="lg"
            title="Context fields"
            description={
              selectedContextEvent
                ? 'Observed on the first diagnostic event matching the selected object.'
                : 'No diagnostic event matching the selected object is available in the unfiltered diagnostics page; fields remain n/a.'
            }
          >
            <div className={styles.tiles}>
              <Metric label="Route" value={selectedContextEvent?.route ?? 'n/a'} />
              <Metric label="Surface" value={selectedContextEvent?.surface ?? 'n/a'} />
              <Metric label="Entry point" value={selectedContextEvent?.entry_point ?? 'n/a'} />
              <Metric label="Client" value={selectedContextEvent?.client ?? 'n/a'} />
              <Metric label="Device" value={selectedContextEvent?.device_id ?? 'n/a'} />
              <Metric label="Visit" value={selectedContextEvent?.visit_id ?? 'n/a'} />
              <Metric label="Calendar context" value="n/a" detail="No authorized connector join" />
              <Metric label="Email context" value="n/a" detail="No authorized connector join" />
              <Metric
                label="After-hours signal"
                value="n/a"
                detail="No reliable timezone/work-schedule contract"
              />
            </div>
          </PanelCard>
          <PanelCard size="lg" title="Context interpretation">
            <Unavailable reason="Causal context and intent are not reliably derivable from current event fields." />
          </PanelCard>
        </TabsContent>

        <TabsContent value="quality" className={styles.tabPanel}>
          <div
            className={styles.blockGrid}
            aria-label="Quality content blocks"
            data-content-block-panel="quality"
            data-content-grid="responsive"
            data-mobile-layout="stacked"
          >
            {CLICKDUMMY_BLOCKS.quality.map(renderClickdummyBlock)}
          </div>
          <PanelCard
            size="lg"
            title="Event Quality diagnostics"
            description="Current Core quality summary, including durable invalid-attempt scope where returned. An unavailable duration field is shown as n/a; a measured zero is shown as a zero."
          >
            {diagnostics?.quality ? (
              <div className={styles.tiles}>
                {(
                  [
                    ['Events', diagnostics.quality.total],
                    ['Event types', diagnostics.quality.event_type_count],
                    ['Missing object ID', diagnostics.quality.missing_object_id],
                    ['Missing surface', diagnostics.quality.missing_surface],
                    ['Missing visit ID', diagnostics.quality.missing_visit_id],
                    ['Missing destination', diagnostics.quality.missing_destination_href],
                    ['Destination opens', diagnostics.quality.destination_open_count],
                    ['Destination closes', diagnostics.quality.destination_close_count],
                    ['Missing object title', diagnostics.quality.missing_object_title],
                    ['Orphan closes', diagnostics.quality.orphan_close_count],
                    ['Stale open visits', diagnostics.quality.stale_open_visit_count],
                    [
                      'Duplicate attempts',
                      diagnostics.quality.duplicate_client_event_attempt_count,
                    ],
                    ['Invalid attempts', diagnostics.quality.invalid_event_count],
                    ['Active duration', formatDuration(diagnostics.quality.active_duration_ms)],
                    ['Idle duration', formatDuration(diagnostics.quality.idle_duration_ms)],
                    ['Visible duration', formatDuration(diagnostics.quality.visible_duration_ms)],
                  ] as const
                ).map(([label, value]) => (
                  <Metric
                    key={label}
                    label={label}
                    value={typeof value === 'string' ? value : formatNumber(value)}
                  />
                ))}
              </div>
            ) : (
              <Unavailable reason="Quality diagnostics are unavailable for this scope." />
            )}
          </PanelCard>
        </TabsContent>

        <TabsContent value="events" className={styles.tabPanel}>
          <div
            className={styles.blockGrid}
            aria-label="Events content blocks"
            data-content-block-panel="events"
            data-content-grid="responsive"
            data-mobile-layout="stacked"
          >
            {CLICKDUMMY_BLOCKS.events.map(renderClickdummyBlock)}
          </div>
        </TabsContent>
      </Tabs>

      <Sheet open={drillOpen} onOpenChange={setDrillOpen}>
        <SheetContent
          side="right"
          size="md"
          title={activeObject?.title ?? 'Object detail'}
          description="Authorized Activity Overview drill-down. No unsupported values are inferred."
          closeLabel="Close"
        >
          <div className={styles.stack}>
            {activeObject && objectBehaviorQuery.data ? (
              <>
                <Metric label="Object type" value={formatLabel(activeObject.object_type)} />
                <Metric label="Last opened" value={formatTimestamp(activeObject.last_opened_at)} />
                <Metric
                  label="Current status"
                  value={formatLabel(objectBehaviorQuery.data.current_status)}
                />
                <Metric
                  label="Next action"
                  value={objectBehaviorQuery.data.recommended_next_action ?? 'n/a'}
                />
                <Metric
                  label="Graph edges"
                  value={formatNumber(graphQuery.data?.graph.relationships.length)}
                />
              </>
            ) : (
              <Unavailable reason="Object detail is unavailable." />
            )}
          </div>
        </SheetContent>
      </Sheet>
    </DashboardFrame>
  )
}

export default ActivityOverviewPage
