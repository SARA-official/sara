// An internal task step 1: the keyword classifier, fast-path reply and compose-policy regex lived here
// for the retired Telegram keyword routing and are gone. Only the intent-class vocabulary stays,
// because SidecarDecisionService still types its routes with it.
export type ChatIntentClass =
  | 'social_chat'
  | 'workspace_read'
  | 'external_research'
  | 'hybrid_research'
  | 'time_action'
  | 'mutation_action'
  | 'clarify_needed'
  | 'general_chat'
