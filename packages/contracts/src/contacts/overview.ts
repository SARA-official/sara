import { z } from 'zod'
import { ContactsV2CountSchema, ContactsV2IdSchema, contactsV2ReadSchema } from './common'

export const ContactsV2OverviewSchema = z.strictObject({
  contact_id: ContactsV2IdSchema,
  summary: z.string().nullable(),
  /** Stored attention and traffic state; a pending empty list is not an exact zero. */
  projection_state: z
    .strictObject({
      attention: z.strictObject({
        state: z.enum(['ready', 'pending', 'rebuilding', 'failed']),
        as_of: z.string().datetime({ offset: true }).nullable(),
      }),
      traffic: z.strictObject({
        state: z.enum(['ready', 'pending', 'rebuilding', 'failed']),
        as_of: z.string().datetime({ offset: true }).nullable(),
      }),
    })
    .optional(),
  attention_items: z.array(
    z.strictObject({
      id: z.string().min(1),
      code: z.string().min(1),
      evidence_href: z.string().nullable(),
      owner_ref: z.string().nullable().optional(),
      action: z
        .strictObject({
          code: z.string().min(1),
          target_ref: z.string().min(1),
          href: z.string().startsWith('/'),
        })
        .nullable()
        .optional(),
      /**
       * SARA's reasoning, so the reader can check it instead of trusting it (decision D3):
       * who stated the item, which rule fired, since when it is open and what it was read from.
       * `rule_v1` is the no-cost rule assessor; `manual` is a person's own decision and wins over
       * it. Absent from older Core.
       */
      derived_by: z.enum(['manual', 'canonical', 'rule_v1']).nullable().optional(),
      reason_code: z.string().nullable().optional(),
      waiting_since: z.string().datetime({ offset: true }).nullable().optional(),
      due_at: z.string().datetime({ offset: true }).nullable().optional(),
      /** `email_message:<id>`, `pattern:<id>` or `task:<id>` refs behind the statement. */
      source_refs: z.array(z.string().min(1)).optional(),
    })
  ),
  /**
   * How many of those items are this viewer's own to act on, counted by Core: `exact` when every
   * source behind them was read completely, a lower bound otherwise. The card shows this number;
   * counting the listed items in the browser would count only what was loaded. Absent from older
   * Core.
   */
  needs_you_count: ContactsV2CountSchema.optional(),
  /**
   * Proposals, open tasks and the principal's unsent drafts to this contact (`draft:<id>`,
   * `code: 'outbound_draft'`, `href` opening the draft in the composer).
   */
  ready_items: z.array(
    z.strictObject({
      id: z.string().min(1),
      code: z.string().min(1),
      capability: z.enum(['ready', 'unavailable']),
      title: z.string().min(1).optional(),
      detail: z.string().nullable().optional(),
      href: z.string().startsWith('/').nullable().optional(),
      actions: z.array(z.string().min(1)).optional(),
      source_refs: z.array(z.string().min(1)).optional(),
      proposal_id: z.string().min(1).optional(),
      proposal_type: z.string().min(1).optional(),
      proposal_status: z.string().min(1).optional(),
      author_agent_ref: z.string().min(1).optional(),
      created_at: z.string().datetime().optional(),
      updated_at: z.string().datetime().optional(),
      accepted_at: z.string().datetime().nullable().optional(),
      executed_at: z.string().datetime().nullable().optional(),
      version: z.string().min(1).optional(),
      feed_item_id: z.string().nullable().optional(),
    })
  ),
  traffic: z.strictObject({
    inbound: ContactsV2CountSchema,
    outbound: ContactsV2CountSchema,
    /**
     * Each direction's share of the exchange in basis points (the two add up to 10000). Core
     * computes it only from two exact counts with a non-zero total; `null` = no share can be
     * stated (a count is unknown or a lower bound, or nothing was exchanged).
     */
    ratio_bps: z
      .strictObject({
        inbound: z.number().int().min(0).max(10_000),
        outbound: z.number().int().min(0).max(10_000),
      })
      .refine((value) => value.inbound + value.outbound === 10_000, 'Shares add up to 10000')
      .nullable()
      .optional(),
  }),
  quick_facts: z.array(z.strictObject({ code: z.string().min(1), value: z.string().nullable() })),
  /**
   * How many ready items exist in total (`ready_items` shows the newest few of each source):
   * exact only when every source behind them was read completely. Absent from older Core.
   */
  ready_count: ContactsV2CountSchema.optional(),
  previews: z.array(
    z.strictObject({
      section: z.string().min(1),
      items: z.array(z.strictObject({ id: z.string().min(1), title: z.string().min(1) })),
      count: ContactsV2CountSchema,
      full_view_href: z.string().startsWith('/').nullable(),
    })
  ),
})
export const ContactsV2OverviewResponseSchema = contactsV2ReadSchema(ContactsV2OverviewSchema)
