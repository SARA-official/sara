-- Contacts D-1 (plan W02-A1 step 5 "one channel writer", A-5/C-4, C011/C012): undo of a channel or
-- postal address a user added by hand by mistake.
--
-- Ending a channel or address keeps it: `valid_to` is set and the row stays as history (an ended
-- email address still resolves the mail it was used in). That needs nothing here. A value typed
-- in by mistake, though, must go for good — otherwise a mistyped address that happens to be
-- someone else's keeps pulling their mail into this contact. `sara_app` has had no DELETE on the
-- W02 channel tables so far, so this migration grants it, and three restrictive policies limit
-- it to exactly what a user typed:
--   * an observation may be deleted only if it is a user's own manual one (`source_ref` `user:…`);
--     backfilled, imported, provider and mail-candidate evidence can never be deleted;
--   * a channel link or postal address may be deleted only while no other evidence than that
--     refers to it.
-- Core applies the same rule before it deletes (and also refuses a channel another contact
-- carries). It checks these grants and the three policy names at runtime
-- (`channelUndoReady` in apps/core/src/services/contacts/channels/writer.ts) and neither offers
-- nor performs an undo until they exist; until then the channel read offers `end` only.
--
-- Nothing here changes an existing row.

GRANT DELETE ON public.contact_channel_link, public.contact_postal_address,
  public.contact_field_observation TO sara_app;

CREATE POLICY contact_field_observation_hand_added_delete ON public.contact_field_observation
  AS RESTRICTIVE FOR DELETE TO sara_app
  USING (source_type = 'manual' AND source_ref LIKE 'user:%');

CREATE POLICY contact_channel_link_hand_added_delete ON public.contact_channel_link
  AS RESTRICTIVE FOR DELETE TO sara_app
  USING (NOT EXISTS (
    SELECT 1 FROM public.contact_field_observation o
    WHERE o.tenant_id = contact_channel_link.tenant_id
      AND o.channel_link_id = contact_channel_link.id
      AND NOT (o.source_type = 'manual' AND o.source_ref LIKE 'user:%')
  ));

CREATE POLICY contact_postal_address_hand_added_delete ON public.contact_postal_address
  AS RESTRICTIVE FOR DELETE TO sara_app
  USING (NOT EXISTS (
    SELECT 1 FROM public.contact_field_observation o
    WHERE o.tenant_id = contact_postal_address.tenant_id
      AND o.postal_address_id = contact_postal_address.id
      AND NOT (o.source_type = 'manual' AND o.source_ref LIKE 'user:%')
  ));
