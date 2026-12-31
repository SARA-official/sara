import { z } from 'zod'

const text = z.string().trim().min(1)
const optional = text.nullable().optional()
const card = z.union([
  text.transform((id) => ({ id, title: null as string | null })),
  z.object({ id: text, title: text.nullable().default(null) }).strict(),
])
const cards = z.array(card).default([])
const tags = z.array(text).default([])

/** `IMPORT-FORMAT.md` of the night build describes the file for its writers. */
export const WorkImportFileSchema = z.object({
  format: z.literal('sara.work-import.v1'),
  project: text,
  topics: z.array(z.object({
    key: text, name: text, label: optional, description: optional, goal: optional,
    places: z.array(text).default([]), sort: z.number().int().optional(), tags, cards, stand: optional,
  }).strict()).default([]),
  milestones: z.array(z.object({
    key: text, title: text, topic: text, description: optional, target: optional, current: optional,
    dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/u).nullable().optional(), tags, cards,
  }).strict()).default([]),
  orders: z.array(z.object({
    key: text, title: text, topic: text.optional(), milestone: text.optional(), why: optional, what: optional, how: optional,
    checks: z.array(text).default([]), tags, cards, note: optional,
    priority: z.enum(['low', 'medium', 'high', 'urgent']).optional(), incident: z.boolean().optional(),
    after: z.array(text).default([]),
  }).strict()).default([]),
  /** Proposals the author takes back; `into`: the order that took one over. */
  withdrawn: z.array(z.object({ key: text, reason: text, into: text.optional() }).strict()).default([]),
}).strict()
export type WorkImportFile = z.infer<typeof WorkImportFileSchema>

/** Everything that is wrong in a file, without a database. References may point to an earlier file. */
export function checkWorkImport(files: WorkImportFile[]): string[] {
  const problems: string[] = []
  const known = { topic: new Map<string, string[]>(), milestone: new Map<string, string>(), order: new Map<string, string[]>() }
  for (const file of files) {
    const add = <T>(kind: string, map: Map<string, T>, items: Array<{ key: string }>, value: (item: never) => T) => {
      const seen = new Set<string>()
      for (const item of items) {
        if (seen.has(item.key)) problems.push(`${kind} "${item.key}" is in the file twice`)
        seen.add(item.key)
        map.set(item.key, value(item as never))
      }
    }
    add('topic', known.topic, file.topics, (topic: WorkImportFile['topics'][number]) => topic.places)
    add('milestone', known.milestone, file.milestones, (milestone: WorkImportFile['milestones'][number]) => milestone.topic)
    add('order', known.order, file.orders, (order: WorkImportFile['orders'][number]) => order.after)
    const need = (map: Map<string, unknown>, kind: string, key: string | undefined, where: string) => {
      if (key !== undefined && !map.has(key)) problems.push(`${where} names the unknown ${kind} "${key}"`)
    }
    for (const topic of file.topics) for (const key of topic.places) need(known.topic, 'topic', key, `topic "${topic.key}"`)
    for (const milestone of file.milestones) need(known.topic, 'topic', milestone.topic, `milestone "${milestone.key}"`)
    for (const order of file.orders) {
      const where = `order "${order.key}"`
      need(known.topic, 'topic', order.topic, where)
      need(known.milestone, 'milestone', order.milestone, where)
      for (const key of order.after) need(known.order, 'order', key, where)
      for (const key of order.after) {
        if (file.withdrawn.some((entry) => entry.key === key)) problems.push(`${where} waits for the withdrawn order "${key}"`)
      }
      const other = order.milestone === undefined ? undefined : known.milestone.get(order.milestone)
      if (order.incident && order.milestone) problems.push(`${where} is an incident and must not name a milestone`)
      if (order.topic && other && !reaches(known.topic, order.topic, other) && !reaches(known.topic, other, order.topic)) {
        problems.push(`${where}: topic "${order.topic}" and the topic "${other}" of its milestone do not lie under each other`)
      }
    }
    // A withdrawn order comes from an earlier import, so it need not be known here.
    const gone = new Set(file.withdrawn.map((entry) => entry.key))
    if (gone.size < file.withdrawn.length) problems.push('a key is withdrawn twice')
    for (const { key, into } of file.withdrawn) {
      const where = `withdrawn "${key}"`
      if (file.orders.some((order) => order.key === key)) problems.push(`${where} is also in "orders"`)
      if (into !== undefined) need(known.order, 'order', into, where)
      if (into !== undefined && gone.has(into)) problems.push(`${where} is taken over by the withdrawn order "${into}"`)
    }
  }
  for (const [kind, map, field] of [['topic', known.topic, 'places'], ['order', known.order, 'after']] as const) {
    for (const key of map.keys()) {
      if ((map.get(key) ?? []).some((next) => reaches(map, next, key))) problems.push(`${kind} "${key}" is in a circle of "${field}"`)
    }
  }
  return problems
}

function reaches(map: Map<string, string[]>, from: string, to: string): boolean {
  const seen = new Set<string>()
  const open = [from]
  for (let key = open.pop(); key !== undefined; key = open.pop()) {
    if (key === to) return true
    if (seen.has(key)) continue
    seen.add(key)
    open.push(...(map.get(key) ?? []))
  }
  return false
}
