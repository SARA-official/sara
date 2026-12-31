import type { WorkOrderPage, WorkOrderState, WorkProject, WorkTopicNode } from '@sara/contracts'
import { sql } from 'kysely'

import { getDatabase } from '../../config/database'
import { assertReadableHere, wordsFor } from './aiLock'
import { readOrderBasis } from './orderBasis'
import { orderComments, orderResults } from './orderTalk'
import * as text from './saraWorkText'
import { findRules } from './topicRules'
import { WorkError } from './workErrors'
import { workReadService } from './WorkReadService'
import { profileIdOf } from './WorkTopicService'

export type WorkView = 'overview' | 'topic' | 'orders' | 'order' | 'needs_owner' | 'running' | 'rules'
export interface WorkReadRequest {
  view: WorkView
  project?: string
  topic?: string
  milestone?: string
  order?: string
  assignee?: string
  states?: (WorkOrderState | 'closed')[]
  text?: string
  closed_since?: string
  page?: string
}
export interface WorkReading { text: string; more?: string }

const ORDERS = 50
const UUID = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}'
const REFERENCE = new RegExp(`^(?:.*\\()?(?:[a-z_]+:)?(${UUID})\\)?$|[?&](?:task|topic)=(${UUID})$`, 'iu')
export const plain = (value: string) => value.normalize('NFC').replace(/\s+/gu, ' ').trim().toLocaleLowerCase('de')

/** The id in a reference as she was shown it: alone, with its kind (`atomic_unit:…`), behind a name in brackets, or in an address. */
export function idIn(wanted: string): string | null {
  const [, id, inAddress] = REFERENCE.exec(wanted.trim()) ?? []
  return (id ?? inAddress)?.toLowerCase() ?? null
}

/** The names that words can mean, as the answers print them: `Thema Chat`, `UI > Chat`, `SARA entwickeln (SARA)`, in quotes. */
function namesIn(wanted: string, what: string): string[] {
  const words = plain(wanted)
  const open = words.replace(/^["„“»]+|["“”«]+$/gu, '')
  const name = open.startsWith(`${plain(what)} `) ? open.slice(what.length + 1) : open
  return [words, open, name, name.split(' > ').at(-1)!, name.replace(/ \([^()]*\)$/u, '')]
}

function exactly<T extends { id: string; name: string }>(items: readonly T[], wanted: string, what: string): T[] {
  const id = idIn(wanted)
  if (id) return items.filter((item) => item.id === id)
  for (const name of namesIn(wanted, what)) {
    const found = items.filter((item) => plain(item.name) === name)
    if (found.length) return found
  }
  return []
}

/** The one entry somebody means: the exact name, else the only one that contains the words. */
export function pick<T extends { id: string; name: string }>(items: readonly T[], wanted: string, what: string): T {
  const exact = exactly(items, wanted, what)
  const found = exact.length ? exact : items.filter((item) => plain(item.name).includes(namesIn(wanted, what)[2]!))
  if (found.length === 1) return found[0]!
  throw new WorkError(found.length ? `Several entries match ${what} "${wanted}": ${found.map((item) => `${item.name} (${item.id})`).join('; ')}. Send the exact name, or what stands in brackets behind it.`
    : `There is no ${what} "${wanted}". Known: ${items.map((item) => item.name).join('; ') || 'none'}.`, 'WORK_INVALID_REQUEST', 404)
}

export async function pickProject(tenantId: string, wanted: string | undefined): Promise<WorkProject> {
  const projects = await workReadService.listProjects(tenantId)
  if (!wanted && projects.length === 1) return projects[0]!
  if (!projects.length) throw new WorkError('This workspace has no project with orders.', 'WORK_PROJECT_NOT_FOUND', 404)
  const byPrefix = projects.find((project) => wanted && plain(project.prefix) === plain(wanted))
  return byPrefix ?? pick(projects, wanted ?? '', 'project')
}

/** `SARA-222`, `Sara 222`, `#222`, `222`, also with the title behind it as the lists print it. */
const NUMBER = /^(?:auftrag )?#?(?:([a-z][a-z0-9]*)[-‐‑–— ])?(\d{1,15})(?:[:,]? (.+))?$/iu

/** The one order somebody means: its number, its reference or its title. A number whose title is another one is refused. */
export async function pickOrder(tenantId: string, wanted: string): Promise<string> {
  const id = idIn(wanted)
  const words = namesIn(wanted, 'Auftrag')[2]!
  const [, prefix = null, no = null, rest] = NUMBER.exec(words) ?? []
  const { rows } = await sql<{ id: string; number: string; title: string | null; named: boolean; total: number }>`
    SELECT o.id, o.number, o.title, o.named, count(*) OVER ()::int AS total FROM (
      SELECT t.id, i.order_prefix || '-' || t.order_no AS number, ${wordsFor('t', sql`t.title`, null)} AS title,
        coalesce(t.id = ${id}::uuid, false) OR coalesce(t.order_no = ${no}::bigint AND i.order_prefix = coalesce(upper(${prefix}::text), i.order_prefix), false) AS named
      FROM task t JOIN initiative i ON i.id = t.initiative_id AND i.tenant_id = t.tenant_id
      WHERE t.tenant_id = ${tenantId}::uuid AND t.order_no IS NOT NULL AND i.order_prefix IS NOT NULL AND t.deleted_at IS NULL
    ) o WHERE o.named OR (${id}::uuid IS NULL AND position(lower(${words}) IN lower(regexp_replace(o.title, '\\s+', ' ', 'g'))) > 0)
    ORDER BY o.named DESC, length(o.title), o.number LIMIT 20`.execute(getDatabase())
  const named = rows.filter((row) => row.named)
  const titled = rows.filter((row) => row.title !== null && plain(row.title) === words)
  const meant = named.filter(({ title }) => rest === undefined || title === null || rest.startsWith(plain(title)) || plain(title).startsWith(rest))
  const found = rest === undefined && named.length ? named : titled.length ? titled : meant.length ? meant : prefix && named.length ? [] : rows.filter((row) => !row.named)
  if (found.length !== 1) {
    const some = (found.length ? found : named).map((row) => `${row.number}${row.title === null ? '' : ` ${row.title}`}`).join('; ')
    throw new WorkError(found.length ? `${rows[0]!.total} orders match "${wanted}": ${some}. Send the number of the one you mean.`
      : some ? `"${wanted}" does not fit: that number is ${some}. Send only the number, or only the title.`
        : `There is no order "${wanted}". Send its number, for example SARA-57, or its title; view=orders with text finds it.`, 'WORK_ORDER_NOT_FOUND', 404)
  }
  await assertReadableHere(getDatabase(), tenantId, found[0]!.id)
  return found[0]!.id
}

/** A Thema appears once per parent; its main place stands for it. */
export async function pickTopic(tenantId: string, wanted: string): Promise<WorkTopicNode> {
  const nodes = (await workReadService.topicNodes(tenantId)).filter((node) => node.isMainPlace)
  const living = nodes.filter((node) => !node.archived)
  // An archived one only by its reference, or by its exact name when no living one has it.
  return pick(!exactly(living, wanted, 'Thema').length && exactly(nodes, wanted, 'Thema').length ? nodes : living, wanted, 'Thema')
}

/** The rule or decision somebody means: its reference from any read, or its words. */
export async function pickRule(tenantId: string, userId: string | null, wanted: string): Promise<string> {
  const id = idIn(wanted)
  const words = ruleWords(wanted)
  const { items, more } = await findRules(tenantId, userId, id ?? words)
  const exact = items.filter((rule) => rule.id === id || plain(rule.text) === words)
  const found = exact.length ? exact : items
  if (found.length === 1) return found[0]!.id
  throw new WorkError(found.length ? `Several rules match "${wanted}"${more ? ', these and more' : ''}: ${found.map((rule) => `${rule.id}: ${rule.text}`).join('; ')}. Send the reference of the one you mean.`
    : `"${wanted}" is no rule or decision that applies now; a plain fact and a withdrawn entry cannot be linked. `
      + 'Find it with project_work_read, view=rules, text=its words, and send the reference printed there. Save a new one with knowledge_remember first.', 'WORK_RULE_NOT_FOUND', 404)
}

/** The words of a rule, also as a Thema prints it: `Regel (UI): …`. */
export const ruleWords = (wanted: string) => plain(wanted).replace(/^(?:regel|entscheidung) \([^()]*\): /u, '')

export async function pickActor(tenantId: string, wanted: string): Promise<{ kind: 'person' | 'employee'; id: string; name: string }> {
  const { rows } = await sql<{ kind: 'person' | 'employee'; id: string; name: string }>`
    SELECT 'employee' AS kind, a.id, coalesce(nullif(btrim(a.display_name), ''), a.name) AS name FROM agent a
    WHERE a.tenant_id = ${tenantId}::uuid AND a.status = 'active'
    UNION ALL
    SELECT 'person', p.id, coalesce(nullif(btrim(p.display_name), ''), nullif(btrim(p.full_name), ''), p.email, '') FROM user_profiles p
    WHERE p.tenant_id = ${tenantId}::uuid AND p.is_active IS NOT FALSE ORDER BY name`.execute(getDatabase())
  return pick(rows, wanted, 'person or employee')
}

/** Reads the project management for SARA. A fixed number of statements per view, whatever is in it. */
export class SaraWorkReader {
  /** `userId`: for whom she reads. */
  constructor(private readonly tenantId: string, private readonly userId: string) {}

  async read(request: WorkReadRequest): Promise<WorkReading> {
    if (request.view === 'orders') return this.orders(request)
    const full = await this.view(request)
    const wanted = Number(request.page ?? 1)
    const { text: part, pages } = text.page(full, Number.isFinite(wanted) ? wanted : 1)
    const current = Math.min(Math.max(Number.isFinite(wanted) ? wanted : 1, 1), pages)
    return { text: pages > 1 ? `${part}\n\n(Teil ${current} von ${pages})` : part, ...(current < pages ? { more: String(current + 1) } : {}) }
  }

  private async view(request: WorkReadRequest): Promise<string> {
    const { tenantId } = this
    if (request.view === 'rules') {
      const { items, more } = await findRules(tenantId, this.userId, idIn(request.text ?? '') ?? request.text ?? '')
      return text.rules(items, more)
    }
    if (request.view === 'order') return this.order(request)
    const project = await pickProject(tenantId, request.project)
    if (request.view === 'topic') {
      if (!request.topic) throw new WorkError('Name the Thema.', 'WORK_INVALID_REQUEST', 400)
      const { id } = await pickTopic(tenantId, request.topic)
      return text.topic(await workReadService.getTopic(tenantId, id), address(project, `topic=${id}`))
    }
    if (request.view === 'needs_owner') {
      return text.needsYou(project, await workReadService.needsPerson(tenantId, project, await profileIdOf(getDatabase(), tenantId, this.userId)))
    }
    const overview = await workReadService.overview(tenantId, project.id, this.userId)
    return request.view === 'running' ? text.running(overview) : text.overview(overview)
  }

  private async order(request: WorkReadRequest): Promise<string> {
    if (!request.order) throw new WorkError('Name the order, for example SARA-57.', 'WORK_INVALID_REQUEST', 400)
    const { tenantId } = this
    const id = await pickOrder(tenantId, request.order)
    const detail = await workReadService.getOrder(tenantId, id)
    const project = await workReadService.requireProject(tenantId, detail.order.project.id)
    const [comments, results, basis, milestone] = await Promise.all([
      orderComments(tenantId, id, project.owner.id), orderResults(tenantId, id), readOrderBasis(tenantId, id),
      detail.order.milestone ? workReadService.getMilestone(tenantId, detail.order.milestone.id) : null,
    ])
    return text.order({ detail, comments, results, basis, milestone, owner: project.owner.name, address: address(project, `task=${id}`) })
  }

  private async orders(request: WorkReadRequest): Promise<WorkReading> {
    const { tenantId } = this
    const project = await pickProject(tenantId, request.project)
    const [topic, assignee, milestones] = await Promise.all([
      request.topic ? pickTopic(tenantId, request.topic) : null,
      request.assignee ? pickActor(tenantId, request.assignee) : null,
      request.milestone ? workReadService.listMilestones(tenantId, project.id) : [],
    ])
    const milestone = request.milestone ? pick(milestones.map((item) => ({ id: item.id, name: item.title })), request.milestone, 'Meilenstein') : null
    const found: WorkOrderPage = await workReadService.listOrders(tenantId, project.id, {
      ...(topic ? { topic: topic.id, below: '1' as const } : {}), ...(milestone ? { milestone: milestone.id } : {}),
      ...(request.states?.length ? { state: request.states } : {}), ...(request.text ? { q: request.text } : {}), ...(request.page ? { cursor: request.page } : {}),
      ...(assignee ? { assigneeId: assignee.id } : {}), ...(request.closed_since ? { closedSince: viennaMidnight(request.closed_since) } : {}), pageSize: ORDERS,
    })
    const lines = found.items.map((order) => text.orderLine(order)).join('\n')
    return {
      text: found.total === 0 ? 'Keine passenden Aufträge.'
        : `${found.total} ${found.total === 1 ? 'Auftrag' : 'Aufträge'}${found.items.length < found.total ? `, hier ${found.items.length}` : ''}:\n${lines}`,
      ...(found.nextCursor ? { more: found.nextCursor } : {}),
    }
  }
}

const address = (project: WorkProject, target: string) => (project.boardId ? `/tasks?board=${project.boardId}&${target}` : `/tasks?${target}`)

/** The beginning of a day in Vienna, whatever the offset is on that day. */
export function viennaMidnight(date: string): Date {
  const utc = new Date(`${date}T00:00:00Z`)
  const local = new Date(utc.toLocaleString('en-US', { timeZone: 'Europe/Vienna' }))
  const shown = new Date(utc.toLocaleString('en-US', { timeZone: 'UTC' }))
  return new Date(utc.getTime() - (local.getTime() - shown.getTime()))
}
