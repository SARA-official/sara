import type { ComboboxOption } from '@/design-system'
import type { TopicNode } from '@/lib/api/work-orders'

/** Every Thema once, in tree order, with its path as the second line. */
export function topicOptions(topics: readonly TopicNode[]): ComboboxOption[] {
  const byId = new Map(topics.filter((topic) => topic.isMainPlace).map((topic) => [topic.id, topic]))
  return [...byId.values()].filter((topic) => !topic.archived).map((topic) => {
    const path: string[] = []
    for (let id = topic.parentId; id && path.length < 50; id = byId.get(id)?.parentId ?? null) path.unshift(byId.get(id)?.name ?? '')
    const description = path.filter(Boolean).join(' › ')
    return { value: topic.id, label: topic.name, searchText: `${description} ${topic.name}`, ...(description ? { description } : {}) }
  })
}

/** The Thema itself and everything below its main place: none of them may become its parent. */
export function descendantsOf(topics: readonly TopicNode[], topicId: string): string[] {
  const found = [topicId]
  for (let index = 0; index < found.length; index += 1)
    for (const topic of topics) if (topic.isMainPlace && topic.parentId === found[index] && !found.includes(topic.id)) found.push(topic.id)
  return found
}
