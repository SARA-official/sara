import { relationshipStrength } from './communicationGrouping'
import { randomUUID } from 'crypto'
import { getDatabase } from '../config/database'

type GraphNode = {
  type: 'internal_user' | 'contact' | 'email'
  id: string
}

function uniqueNodes(nodes: GraphNode[]): GraphNode[] {
  const map = new Map<string, GraphNode>()
  for (const node of nodes) map.set(`${node.type}:${node.id}`, node)
  return [...map.values()]
}

function sortPair(a: GraphNode, b: GraphNode): [GraphNode, GraphNode] {
  const left = `${a.type}:${a.id}`
  const right = `${b.type}:${b.id}`
  return left <= right ? [a, b] : [b, a]
}

export class ParticipantGraphService {
  private db = getDatabase()

  async refreshForThread(input: {
    tenantId: string
    threadId: string
    userId: string
    lastInteractionAt: Date | null
    firstInteractionAt: Date | null
    messageCount: number
    outboundRatio: number | null
    avgResponseTime: number | null
    topicRef: string | null
  }): Promise<void> {
    const participants = await this.db
      .selectFrom('thread_participant')
      .select(['contact_id', 'email_norm'])
      .where('thread_id', '=', input.threadId)
      .execute()

    const nodes = uniqueNodes([
      { type: 'internal_user', id: input.userId },
      ...participants.map((row) =>
        row.contact_id
          ? ({ type: 'contact', id: row.contact_id } as GraphNode)
          : ({ type: 'email', id: row.email_norm } as GraphNode)
      ),
    ]).filter((node) => Boolean(node.id))

    if (nodes.length < 2) return

    const firstAt = input.firstInteractionAt || input.lastInteractionAt || new Date()
    const lastAt = input.lastInteractionAt || input.firstInteractionAt || new Date()
    const strength = relationshipStrength(input)

    for (let i = 0; i < nodes.length; i += 1) {
      for (let j = i + 1; j < nodes.length; j += 1) {
        const [a, b] = sortPair(nodes[i], nodes[j])
        const existing = await this.db
          .selectFrom('participant_graph_edge')
          .select([
            'id',
            'message_count',
            'thread_count',
            'first_interaction_at',
            'last_interaction_at',
          ])
          .where('tenant_id', '=', input.tenantId)
          .where('node_a_type', '=', a.type)
          .where('node_a_id', '=', a.id)
          .where('node_b_type', '=', b.type)
          .where('node_b_id', '=', b.id)
          .executeTakeFirst()

        const values = {
          tenant_id: input.tenantId,
          node_a_type: a.type,
          node_a_id: a.id,
          node_b_type: b.type,
          node_b_id: b.id,
          first_interaction_at:
            existing && existing.first_interaction_at < firstAt
              ? existing.first_interaction_at
              : firstAt,
          last_interaction_at:
            existing && existing.last_interaction_at > lastAt
              ? existing.last_interaction_at
              : lastAt,
          message_count: Math.max(input.messageCount, existing?.message_count || 0),
          thread_count: Math.max(1, (existing?.thread_count || 0) + (existing ? 0 : 1)),
          directionality_ratio: input.outboundRatio,
          avg_response_time: input.avgResponseTime,
          relationship_strength_score: strength,
          last_topic_vector_ref: input.topicRef,
          dominant_hat: null,
          updated_at: new Date(),
        }

        await this.db
          .insertInto('participant_graph_edge')
          .values({
            id: randomUUID(),
            created_at: new Date(),
            ...values,
          })
          .onConflict((oc) =>
            oc
              .columns(['tenant_id', 'node_a_type', 'node_a_id', 'node_b_type', 'node_b_id'])
              .doUpdateSet(values)
          )
          .execute()
      }
    }
  }
}

export const participantGraphService = new ParticipantGraphService()
