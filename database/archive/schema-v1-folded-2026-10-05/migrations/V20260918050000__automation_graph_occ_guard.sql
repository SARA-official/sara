-- ACT-09: OCC guard for the automation_graph dual-writer race. The chat/agent path
-- (AutomationService, via a legacy-import adapter) and the visual Workflow Builder
-- (WorkflowBuilderService) both upsert automation_graph/automation_compiled for the same
-- automation_id with no version check today -- whichever writer runs last silently wins. This adds
-- the monotonic counter both writers condition their upsert on going forward: see
-- WorkflowBuilderService.saveGraph()/compileGraph() in apps/core/src/services/WorkflowBuilderService.ts.
ALTER TABLE public.automation_graph
  ADD COLUMN graph_version integer NOT NULL DEFAULT 1
  CONSTRAINT automation_graph_graph_version_positive CHECK (graph_version > 0);

-- automation_compiled.compiled_version already exists in the Schema V1 baseline but has been a
-- hardcoded literal 1 in both writers -- dead weight, not a freshness signal. No structural change
-- here: application code now sets it to the automation_graph.graph_version the IR was compiled
-- from, so staleness reads as `compiled_version < automation_graph.graph_version`, with no second
-- independent counter needed.
