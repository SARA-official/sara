/**
 * Object Layer all-object finish seeds.
 *
 * Adds deterministic field/profile/recipe coverage for the non-prompt object
 * families that already have object_ref registration.
 */

export const up = `
INSERT INTO object_field_definition (
  field_key,
  label,
  description,
  value_type,
  field_group,
  applies_to_object_types,
  applies_to_schema_profiles,
  aliases,
  is_core,
  is_sensitive
) VALUES
  ('person.first_name', 'First name', 'Contact first name.', 'string', 'person', ARRAY['contact']::TEXT[], ARRAY['contact.identity.v1']::TEXT[], ARRAY['first name','given name']::TEXT[], TRUE, FALSE),
  ('person.last_name', 'Last name', 'Contact last name.', 'string', 'person', ARRAY['contact']::TEXT[], ARRAY['contact.identity.v1']::TEXT[], ARRAY['last name','family name']::TEXT[], TRUE, FALSE),
  ('person.phone', 'Phone', 'Contact phone number.', 'phone', 'person', ARRAY['contact']::TEXT[], ARRAY['contact.identity.v1']::TEXT[], ARRAY['telephone','mobile']::TEXT[], FALSE, TRUE),
  ('person.formality', 'Formality', 'Preferred formality for contact communication.', 'string', 'person', ARRAY['contact']::TEXT[], ARRAY['contact.identity.v1']::TEXT[], ARRAY['du','sie']::TEXT[], FALSE, FALSE),
  ('person.preferred_language', 'Preferred language', 'Preferred contact language.', 'string', 'person', ARRAY['contact']::TEXT[], ARRAY['contact.identity.v1']::TEXT[], ARRAY['language']::TEXT[], FALSE, FALSE),
  ('person.nickname', 'Nickname', 'Contact nickname.', 'string', 'person', ARRAY['contact']::TEXT[], ARRAY['contact.identity.v1']::TEXT[], ARRAY['alias']::TEXT[], FALSE, FALSE),
  ('person.linkedin_url', 'LinkedIn URL', 'Contact LinkedIn URL.', 'url', 'person', ARRAY['contact']::TEXT[], ARRAY['contact.identity.v1']::TEXT[], ARRAY['linkedin']::TEXT[], FALSE, FALSE),
  ('contact.company_count', 'Linked company count', 'Number of company links for contact.', 'number', 'contact', ARRAY['contact']::TEXT[], ARRAY['contact.identity.v1']::TEXT[], ARRAY['companies']::TEXT[], TRUE, FALSE),

  ('company.website', 'Company website', 'Company website URL.', 'url', 'company', ARRAY['company']::TEXT[], ARRAY['company.identity.v1']::TEXT[], ARRAY['website','homepage']::TEXT[], TRUE, FALSE),
  ('company.industry', 'Company industry', 'Company industry.', 'string', 'company', ARRAY['company']::TEXT[], ARRAY['company.identity.v1']::TEXT[], ARRAY['sector']::TEXT[], FALSE, FALSE),
  ('company.size', 'Company size', 'Company size band.', 'string', 'company', ARRAY['company']::TEXT[], ARRAY['company.identity.v1']::TEXT[], ARRAY['employees']::TEXT[], FALSE, FALSE),
  ('company.contact_count', 'Linked contact count', 'Number of contacts linked to company.', 'number', 'company', ARRAY['company']::TEXT[], ARRAY['company.identity.v1']::TEXT[], ARRAY['contacts']::TEXT[], TRUE, FALSE),

  ('initiative.name', 'Initiative name', 'Initiative display name.', 'string', 'initiative', ARRAY['initiative']::TEXT[], ARRAY['initiative.execution.v1']::TEXT[], ARRAY['name']::TEXT[], TRUE, FALSE),
  ('initiative.code', 'Initiative code', 'Initiative short code.', 'string', 'initiative', ARRAY['initiative']::TEXT[], ARRAY['initiative.execution.v1']::TEXT[], ARRAY['code']::TEXT[], FALSE, FALSE),
  ('initiative.status', 'Initiative status', 'Initiative lifecycle status.', 'string', 'initiative', ARRAY['initiative']::TEXT[], ARRAY['initiative.execution.v1']::TEXT[], ARRAY['status']::TEXT[], TRUE, FALSE),
  ('initiative.type', 'Initiative type', 'Initiative type.', 'string', 'initiative', ARRAY['initiative']::TEXT[], ARRAY['initiative.execution.v1']::TEXT[], ARRAY['type']::TEXT[], FALSE, FALSE),
  ('initiative.owner_person_id', 'Owner person ID', 'Initiative owner contact id.', 'object_ref', 'initiative', ARRAY['initiative']::TEXT[], ARRAY['initiative.execution.v1']::TEXT[], ARRAY['owner']::TEXT[], TRUE, FALSE),
  ('initiative.lead_agent_id', 'Lead agent ID', 'Initiative lead agent id.', 'object_ref', 'initiative', ARRAY['initiative']::TEXT[], ARRAY['initiative.execution.v1']::TEXT[], ARRAY['lead agent']::TEXT[], FALSE, FALSE),
  ('initiative.start_date', 'Start date', 'Initiative start date.', 'date', 'initiative', ARRAY['initiative']::TEXT[], ARRAY['initiative.execution.v1']::TEXT[], ARRAY['start']::TEXT[], FALSE, FALSE),
  ('initiative.target_date', 'Target date', 'Initiative target date.', 'date', 'initiative', ARRAY['initiative']::TEXT[], ARRAY['initiative.execution.v1']::TEXT[], ARRAY['target','deadline']::TEXT[], TRUE, FALSE),
  ('initiative.priority', 'Priority', 'Initiative priority.', 'number', 'initiative', ARRAY['initiative']::TEXT[], ARRAY['initiative.execution.v1']::TEXT[], ARRAY['priority']::TEXT[], TRUE, FALSE),
  ('initiative.risk_level', 'Risk level', 'Initiative risk level.', 'string', 'initiative', ARRAY['initiative']::TEXT[], ARRAY['initiative.execution.v1']::TEXT[], ARRAY['risk']::TEXT[], FALSE, FALSE),
  ('initiative.goal_count', 'Goal count', 'Number of initiative goals.', 'number', 'initiative', ARRAY['initiative']::TEXT[], ARRAY['initiative.execution.v1']::TEXT[], ARRAY['goals']::TEXT[], TRUE, FALSE),
  ('initiative.deliverable_count', 'Deliverable count', 'Number of initiative deliverables.', 'number', 'initiative', ARRAY['initiative']::TEXT[], ARRAY['initiative.execution.v1']::TEXT[], ARRAY['deliverables']::TEXT[], TRUE, FALSE),
  ('initiative.has_definition', 'Has definition', 'Whether initiative definition exists.', 'boolean', 'initiative', ARRAY['initiative']::TEXT[], ARRAY['initiative.execution.v1']::TEXT[], ARRAY[]::TEXT[], TRUE, FALSE),
  ('initiative.has_mission', 'Has mission', 'Whether initiative mission text exists.', 'boolean', 'initiative', ARRAY['initiative']::TEXT[], ARRAY['initiative.execution.v1']::TEXT[], ARRAY[]::TEXT[], FALSE, FALSE),

  ('initiative_goal.title', 'Goal title', 'Initiative goal title.', 'string', 'initiative_goal', ARRAY['initiative_goal']::TEXT[], ARRAY['initiative_goal.execution.v1']::TEXT[], ARRAY['title']::TEXT[], TRUE, FALSE),
  ('initiative_goal.status', 'Goal status', 'Initiative goal status.', 'string', 'initiative_goal', ARRAY['initiative_goal']::TEXT[], ARRAY['initiative_goal.execution.v1']::TEXT[], ARRAY['status']::TEXT[], TRUE, FALSE),
  ('initiative_goal.priority', 'Goal priority', 'Initiative goal priority.', 'number', 'initiative_goal', ARRAY['initiative_goal']::TEXT[], ARRAY['initiative_goal.execution.v1']::TEXT[], ARRAY['priority']::TEXT[], TRUE, FALSE),
  ('initiative_goal.start_date', 'Goal start date', 'Initiative goal start date.', 'date', 'initiative_goal', ARRAY['initiative_goal']::TEXT[], ARRAY['initiative_goal.execution.v1']::TEXT[], ARRAY['start']::TEXT[], FALSE, FALSE),
  ('initiative_goal.end_date', 'Goal end date', 'Initiative goal end date.', 'date', 'initiative_goal', ARRAY['initiative_goal']::TEXT[], ARRAY['initiative_goal.execution.v1']::TEXT[], ARRAY['end','deadline']::TEXT[], TRUE, FALSE),
  ('initiative_goal.metric_id', 'Metric ID', 'Initiative goal metric id.', 'object_ref', 'initiative_goal', ARRAY['initiative_goal']::TEXT[], ARRAY['initiative_goal.execution.v1']::TEXT[], ARRAY['metric']::TEXT[], FALSE, FALSE),
  ('initiative_goal.target_value', 'Target value', 'Initiative goal target value.', 'string', 'initiative_goal', ARRAY['initiative_goal']::TEXT[], ARRAY['initiative_goal.execution.v1']::TEXT[], ARRAY['target']::TEXT[], TRUE, FALSE),
  ('initiative_goal.current_value', 'Current value', 'Current goal metric value.', 'string', 'initiative_goal', ARRAY['initiative_goal']::TEXT[], ARRAY['initiative_goal.execution.v1']::TEXT[], ARRAY['current']::TEXT[], TRUE, FALSE),
  ('initiative_goal.has_next_move', 'Has next move', 'Whether goal next move exists.', 'boolean', 'initiative_goal', ARRAY['initiative_goal']::TEXT[], ARRAY['initiative_goal.execution.v1']::TEXT[], ARRAY['next move']::TEXT[], FALSE, FALSE),

  ('initiative_deliverable.title', 'Deliverable title', 'Initiative deliverable title.', 'string', 'initiative_deliverable', ARRAY['initiative_deliverable']::TEXT[], ARRAY['initiative_deliverable.execution.v1']::TEXT[], ARRAY['title']::TEXT[], TRUE, FALSE),
  ('initiative_deliverable.status', 'Deliverable status', 'Initiative deliverable status.', 'string', 'initiative_deliverable', ARRAY['initiative_deliverable']::TEXT[], ARRAY['initiative_deliverable.execution.v1']::TEXT[], ARRAY['status']::TEXT[], TRUE, FALSE),
  ('initiative_deliverable.due_date', 'Due date', 'Deliverable due date.', 'date', 'initiative_deliverable', ARRAY['initiative_deliverable']::TEXT[], ARRAY['initiative_deliverable.execution.v1']::TEXT[], ARRAY['due']::TEXT[], TRUE, FALSE),
  ('initiative_deliverable.owner_person_id', 'Owner person ID', 'Deliverable owner contact id.', 'object_ref', 'initiative_deliverable', ARRAY['initiative_deliverable']::TEXT[], ARRAY['initiative_deliverable.execution.v1']::TEXT[], ARRAY['owner']::TEXT[], TRUE, FALSE),
  ('initiative_deliverable.owner_agent_id', 'Owner agent ID', 'Deliverable owner agent id.', 'object_ref', 'initiative_deliverable', ARRAY['initiative_deliverable']::TEXT[], ARRAY['initiative_deliverable.execution.v1']::TEXT[], ARRAY['agent']::TEXT[], FALSE, FALSE),
  ('initiative_deliverable.description_present', 'Description present', 'Whether deliverable description exists.', 'boolean', 'initiative_deliverable', ARRAY['initiative_deliverable']::TEXT[], ARRAY['initiative_deliverable.execution.v1']::TEXT[], ARRAY['description']::TEXT[], TRUE, FALSE),

  ('proposal.title', 'Proposal title', 'AI proposal title.', 'string', 'proposal', ARRAY['ai_proposal']::TEXT[], ARRAY['proposal.review.v1']::TEXT[], ARRAY['title']::TEXT[], TRUE, FALSE),
  ('proposal.type', 'Proposal type', 'AI proposal type.', 'string', 'proposal', ARRAY['ai_proposal']::TEXT[], ARRAY['proposal.review.v1']::TEXT[], ARRAY['type']::TEXT[], TRUE, FALSE),
  ('proposal.status', 'Proposal status', 'AI proposal status.', 'string', 'proposal', ARRAY['ai_proposal']::TEXT[], ARRAY['proposal.review.v1']::TEXT[], ARRAY['status']::TEXT[], TRUE, FALSE),
  ('proposal.contact_id', 'Proposal contact ID', 'Proposal related contact id.', 'object_ref', 'proposal', ARRAY['ai_proposal']::TEXT[], ARRAY['proposal.review.v1']::TEXT[], ARRAY['contact']::TEXT[], FALSE, FALSE),
  ('proposal.project_id', 'Proposal project ID', 'Proposal related project id.', 'object_ref', 'proposal', ARRAY['ai_proposal']::TEXT[], ARRAY['proposal.review.v1']::TEXT[], ARRAY['project']::TEXT[], FALSE, FALSE),
  ('proposal.agent_id', 'Proposal agent ID', 'Proposal agent id.', 'object_ref', 'proposal', ARRAY['ai_proposal']::TEXT[], ARRAY['proposal.review.v1']::TEXT[], ARRAY['agent']::TEXT[], FALSE, FALSE),
  ('proposal.auto_execute', 'Auto execute', 'Whether proposal can auto-execute.', 'boolean', 'proposal', ARRAY['ai_proposal']::TEXT[], ARRAY['proposal.review.v1']::TEXT[], ARRAY['auto execute']::TEXT[], TRUE, FALSE),
  ('proposal.was_edited', 'Was edited', 'Whether proposal was edited.', 'boolean', 'proposal', ARRAY['ai_proposal']::TEXT[], ARRAY['proposal.review.v1']::TEXT[], ARRAY['edited']::TEXT[], FALSE, FALSE),
  ('proposal.summary_present', 'Summary present', 'Whether proposal summary exists.', 'boolean', 'proposal', ARRAY['ai_proposal']::TEXT[], ARRAY['proposal.review.v1']::TEXT[], ARRAY['summary']::TEXT[], TRUE, FALSE),
  ('proposal.final_text_present', 'Final text present', 'Whether final proposal text exists.', 'boolean', 'proposal', ARRAY['ai_proposal']::TEXT[], ARRAY['proposal.review.v1']::TEXT[], ARRAY['final text']::TEXT[], TRUE, FALSE),
  ('proposal.actions_count', 'Actions count', 'Number of proposal actions.', 'number', 'proposal', ARRAY['ai_proposal']::TEXT[], ARRAY['proposal.review.v1']::TEXT[], ARRAY['actions']::TEXT[], TRUE, FALSE),
  ('proposal.accepted_at', 'Accepted at', 'Proposal accepted timestamp.', 'datetime', 'proposal', ARRAY['ai_proposal']::TEXT[], ARRAY['proposal.review.v1']::TEXT[], ARRAY['accepted']::TEXT[], FALSE, FALSE),
  ('proposal.executed_at', 'Executed at', 'Proposal executed timestamp.', 'datetime', 'proposal', ARRAY['ai_proposal']::TEXT[], ARRAY['proposal.review.v1']::TEXT[], ARRAY['executed']::TEXT[], FALSE, FALSE),

  ('agent_todo.run_id', 'Agent run ID', 'Parent agent run id.', 'object_ref', 'agent_todo', ARRAY['agent_todo']::TEXT[], ARRAY['agent_todo.execution.v1']::TEXT[], ARRAY['run']::TEXT[], TRUE, FALSE),
  ('agent_todo.status', 'Agent todo status', 'Agent todo status.', 'string', 'agent_todo', ARRAY['agent_todo']::TEXT[], ARRAY['agent_todo.execution.v1']::TEXT[], ARRAY['status']::TEXT[], TRUE, FALSE),
  ('agent_todo.run_status', 'Agent run status', 'Parent agent run status.', 'string', 'agent_todo', ARRAY['agent_todo']::TEXT[], ARRAY['agent_todo.execution.v1']::TEXT[], ARRAY['run status']::TEXT[], TRUE, FALSE),
  ('agent_todo.dependency_count', 'Dependency count', 'Number of todo dependencies.', 'number', 'agent_todo', ARRAY['agent_todo']::TEXT[], ARRAY['agent_todo.execution.v1']::TEXT[], ARRAY['dependencies']::TEXT[], TRUE, FALSE),
  ('agent_todo.assigned_agent_id', 'Assigned agent ID', 'Assigned agent id.', 'object_ref', 'agent_todo', ARRAY['agent_todo']::TEXT[], ARRAY['agent_todo.execution.v1']::TEXT[], ARRAY['assigned agent']::TEXT[], FALSE, FALSE),
  ('agent_todo.description_present', 'Description present', 'Whether todo description exists.', 'boolean', 'agent_todo', ARRAY['agent_todo']::TEXT[], ARRAY['agent_todo.execution.v1']::TEXT[], ARRAY['description']::TEXT[], TRUE, FALSE)
ON CONFLICT (field_key) DO UPDATE SET
  label = EXCLUDED.label,
  description = EXCLUDED.description,
  value_type = EXCLUDED.value_type,
  field_group = EXCLUDED.field_group,
  applies_to_object_types = EXCLUDED.applies_to_object_types,
  applies_to_schema_profiles = EXCLUDED.applies_to_schema_profiles,
  aliases = EXCLUDED.aliases,
  is_core = EXCLUDED.is_core,
  is_sensitive = EXCLUDED.is_sensitive,
  updated_at = NOW();

INSERT INTO object_schema_profile (
  profile_key,
  object_type,
  semantic_type,
  required_fields,
  recommended_fields,
  optional_fields,
  relation_rules,
  extraction_rules,
  validation_rules,
  version,
  is_active
) VALUES
  ('contact.identity.v1', 'contact', 'identity', ARRAY['person.full_name']::TEXT[], ARRAY['person.email','person.phone','contact.company_count']::TEXT[], ARRAY['person.first_name','person.last_name','person.nickname','person.formality','person.preferred_language','person.linkedin_url']::TEXT[], '[{"source":"contact.company_count","relationship":"belongs_to","target":"company"}]'::jsonb, '{}'::jsonb, '{}'::jsonb, 1, TRUE),
  ('company.identity.v1', 'company', 'identity', ARRAY['company.name']::TEXT[], ARRAY['company.domain','company.website','company.contact_count']::TEXT[], ARRAY['company.industry','company.size','company.vat_id']::TEXT[], '[{"source":"company.contact_count","relationship":"concerns_person","target":"contact"}]'::jsonb, '{}'::jsonb, '{}'::jsonb, 1, TRUE),
  ('initiative.execution.v1', 'initiative', 'execution', ARRAY['initiative.name','initiative.status']::TEXT[], ARRAY['initiative.owner_person_id','initiative.target_date','initiative.goal_count','initiative.deliverable_count']::TEXT[], ARRAY['initiative.code','initiative.risk_level','initiative.priority']::TEXT[], '[{"source":"initiative.owner_person_id","relationship":"owned_by","target":"contact"}]'::jsonb, '{}'::jsonb, '{}'::jsonb, 1, TRUE),
  ('initiative_goal.execution.v1', 'initiative_goal', 'execution', ARRAY['initiative_goal.title','initiative_goal.status']::TEXT[], ARRAY['initiative_goal.end_date','initiative_goal.target_value','initiative_goal.current_value']::TEXT[], ARRAY['initiative_goal.metric_id']::TEXT[], '[{"relationship":"belongs_to","target":"initiative"}]'::jsonb, '{}'::jsonb, '{}'::jsonb, 1, TRUE),
  ('initiative_deliverable.execution.v1', 'initiative_deliverable', 'execution', ARRAY['initiative_deliverable.title','initiative_deliverable.status']::TEXT[], ARRAY['initiative_deliverable.due_date','initiative_deliverable.owner_person_id']::TEXT[], ARRAY['initiative_deliverable.description_present']::TEXT[], '[{"relationship":"belongs_to","target":"initiative"},{"source":"initiative_deliverable.owner_person_id","relationship":"owned_by","target":"contact"}]'::jsonb, '{}'::jsonb, '{}'::jsonb, 1, TRUE),
  ('proposal.review.v1', 'ai_proposal', 'review', ARRAY['proposal.title','proposal.status','proposal.type']::TEXT[], ARRAY['proposal.summary_present','proposal.actions_count','proposal.auto_execute']::TEXT[], ARRAY['proposal.contact_id','proposal.project_id']::TEXT[], '[{"source":"proposal.contact_id","relationship":"concerns_person","target":"contact"}]'::jsonb, '{}'::jsonb, '{}'::jsonb, 1, TRUE),
  ('agent_todo.execution.v1', 'agent_todo', 'execution', ARRAY['agent_todo.status','agent_todo.run_id']::TEXT[], ARRAY['agent_todo.dependency_count','agent_todo.description_present']::TEXT[], ARRAY['agent_todo.assigned_agent_id']::TEXT[], '[{"source":"agent_todo.assigned_agent_id","relationship":"assigned_to","target":"agent"}]'::jsonb, '{}'::jsonb, '{}'::jsonb, 1, TRUE)
ON CONFLICT (profile_key) DO UPDATE SET
  object_type = EXCLUDED.object_type,
  semantic_type = EXCLUDED.semantic_type,
  required_fields = EXCLUDED.required_fields,
  recommended_fields = EXCLUDED.recommended_fields,
  optional_fields = EXCLUDED.optional_fields,
  relation_rules = EXCLUDED.relation_rules,
  extraction_rules = EXCLUDED.extraction_rules,
  validation_rules = EXCLUDED.validation_rules,
  version = EXCLUDED.version,
  is_active = EXCLUDED.is_active,
  updated_at = NOW();

INSERT INTO context_pack_recipe (
  recipe_key,
  purpose,
  allowed_object_types,
  allowed_schema_profiles,
  include_projection,
  include_fields,
  include_items,
  include_verified_snippets,
  include_evidence,
  include_relationships,
  include_relation_candidates,
  include_memory_candidates,
  include_source_map,
  include_full_source_text,
  max_related_objects,
  max_snippets,
  max_segments,
  source_policy,
  field_filter,
  runtime_defaults,
  is_active
) VALUES
  ('initiative_execution_pack', 'Initiative/goal/deliverable deterministic execution context.', ARRAY['initiative','initiative_goal','initiative_deliverable']::TEXT[], ARRAY['initiative.execution.v1','initiative_goal.execution.v1','initiative_deliverable.execution.v1']::TEXT[], TRUE, TRUE, TRUE, TRUE, TRUE, TRUE, TRUE, FALSE, TRUE, FALSE, 20, 30, 60, '{"raw_source_default":false,"detail_tool_required_for_final_strategy":true}'::jsonb, '{}'::jsonb, '{"runtime":"task"}'::jsonb, TRUE),
  ('proposal_review_pack', 'AI proposal review context without proposal body by default.', ARRAY['ai_proposal']::TEXT[], ARRAY['proposal.review.v1']::TEXT[], TRUE, TRUE, TRUE, TRUE, TRUE, TRUE, TRUE, FALSE, TRUE, FALSE, 10, 20, 40, '{"raw_source_default":false,"detail_tool_required_before_accept_or_execute":true}'::jsonb, '{}'::jsonb, '{"runtime":"task"}'::jsonb, TRUE),
  ('agent_todo_execution_pack', 'Agent todo execution context without live prompt execution.', ARRAY['agent_todo']::TEXT[], ARRAY['agent_todo.execution.v1']::TEXT[], TRUE, TRUE, TRUE, TRUE, TRUE, TRUE, TRUE, FALSE, TRUE, FALSE, 10, 20, 40, '{"raw_source_default":false,"detail_tool_required_before_execution_guidance":true}'::jsonb, '{}'::jsonb, '{"runtime":"task"}'::jsonb, TRUE)
ON CONFLICT (recipe_key) DO UPDATE SET
  purpose = EXCLUDED.purpose,
  allowed_object_types = EXCLUDED.allowed_object_types,
  allowed_schema_profiles = EXCLUDED.allowed_schema_profiles,
  include_projection = EXCLUDED.include_projection,
  include_fields = EXCLUDED.include_fields,
  include_items = EXCLUDED.include_items,
  include_verified_snippets = EXCLUDED.include_verified_snippets,
  include_evidence = EXCLUDED.include_evidence,
  include_relationships = EXCLUDED.include_relationships,
  include_relation_candidates = EXCLUDED.include_relation_candidates,
  include_memory_candidates = EXCLUDED.include_memory_candidates,
  include_source_map = EXCLUDED.include_source_map,
  include_full_source_text = EXCLUDED.include_full_source_text,
  max_related_objects = EXCLUDED.max_related_objects,
  max_snippets = EXCLUDED.max_snippets,
  max_segments = EXCLUDED.max_segments,
  source_policy = EXCLUDED.source_policy,
  field_filter = EXCLUDED.field_filter,
  runtime_defaults = EXCLUDED.runtime_defaults,
  is_active = EXCLUDED.is_active,
  updated_at = NOW();
`

export const down = `
DELETE FROM context_pack_recipe
WHERE recipe_key IN (
  'initiative_execution_pack',
  'proposal_review_pack',
  'agent_todo_execution_pack'
);

DELETE FROM object_schema_profile
WHERE profile_key IN (
  'contact.identity.v1',
  'company.identity.v1',
  'initiative.execution.v1',
  'initiative_goal.execution.v1',
  'initiative_deliverable.execution.v1',
  'proposal.review.v1',
  'agent_todo.execution.v1'
);

DELETE FROM object_field_definition
WHERE field_key IN (
  'person.first_name',
  'person.last_name',
  'person.phone',
  'person.formality',
  'person.preferred_language',
  'person.nickname',
  'person.linkedin_url',
  'contact.company_count',
  'company.website',
  'company.industry',
  'company.size',
  'company.contact_count',
  'initiative.name',
  'initiative.code',
  'initiative.status',
  'initiative.type',
  'initiative.owner_person_id',
  'initiative.lead_agent_id',
  'initiative.start_date',
  'initiative.target_date',
  'initiative.priority',
  'initiative.risk_level',
  'initiative.goal_count',
  'initiative.deliverable_count',
  'initiative.has_definition',
  'initiative.has_mission',
  'initiative_goal.title',
  'initiative_goal.status',
  'initiative_goal.priority',
  'initiative_goal.start_date',
  'initiative_goal.end_date',
  'initiative_goal.metric_id',
  'initiative_goal.target_value',
  'initiative_goal.current_value',
  'initiative_goal.has_next_move',
  'initiative_deliverable.title',
  'initiative_deliverable.status',
  'initiative_deliverable.due_date',
  'initiative_deliverable.owner_person_id',
  'initiative_deliverable.owner_agent_id',
  'initiative_deliverable.description_present',
  'proposal.title',
  'proposal.type',
  'proposal.status',
  'proposal.contact_id',
  'proposal.project_id',
  'proposal.agent_id',
  'proposal.auto_execute',
  'proposal.was_edited',
  'proposal.summary_present',
  'proposal.final_text_present',
  'proposal.actions_count',
  'proposal.accepted_at',
  'proposal.executed_at',
  'agent_todo.run_id',
  'agent_todo.status',
  'agent_todo.run_status',
  'agent_todo.dependency_count',
  'agent_todo.assigned_agent_id',
  'agent_todo.description_present'
);
`
