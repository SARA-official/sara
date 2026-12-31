-- Index the requested calendar changes, including confirmed cuts and lost replies.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_action_log_calendar_removals
  ON public.action_log (tenant_id, actor_id, (intent_json #>> '{payload,event_id}'))
  WHERE actor_type = 'user' AND (intent_json->>'intent' = 'calendar.event.cancel'
    OR (intent_json->>'intent' = 'calendar.event.update'
      AND (intent_json #>> '{payload,prepared_effect,action}' IN ('remove_copy','end','decline','edit')
        OR intent_json #>> '{payload,prepared_effect,scope}' = 'occurrence')));
