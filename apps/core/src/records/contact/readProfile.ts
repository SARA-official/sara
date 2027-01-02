// The labels of a contact's e-mail addresses, phones and web addresses.
import { sql } from 'kysely'

export interface ChannelLabel { value: string; label: string }

/** One column of the contact's own read, no statement of its own. Expects the contact as `p`. The main address and number
 * stand in `contact.contacts` without their label, so only the channel itself knows it. */
export const channelLabelsColumn = sql<ChannelLabel[] | null>`(SELECT jsonb_agg(jsonb_build_object('value', l.value_raw, 'label', btrim(l.label))
    ORDER BY l.type, l.is_primary DESC, l.created_at, l.id) FROM public.contact_channel_link l
  WHERE l.tenant_id = p.tenant_id AND l.person_id = p.id AND l.valid_to IS NULL AND btrim(l.label) <> '')`

/** "value (label)" for every label that the texts already shown do not carry. */
export function labelledChannels(labels: readonly ChannelLabel[] | null | undefined, shown: readonly string[]): string[] {
  return (labels ?? []).map(({ value, label }) => `${value.trim()} (${label})`).filter(text => !shown.includes(text))
}
