-- dev-control, migration 0005 (plugin version 0.5.0): decisions that are asked and answered
-- (PLG-L06).
--
-- The decision store (`decisions/src/store.ts`) applies the DecisionRequest contract
-- (`@sara/plugin-contracts`, decision-requests.ts): options with their consequences, recipients as
-- the request's targets, and one answer. The record JSON stays what is read; these columns repeat
-- options, recipients and the answer so the database itself refuses a half-recorded answer and an
-- answer on a decision that is still proposed. A 0.4.0 row has no options, no recipients and no
-- answer, which is exactly what the defaults say.
--
-- Same contract as 0002-0004: runs as the installation's owner role with search_path =
-- <installation schema>, pg_catalog. No IF NOT EXISTS, no procedural code: the ledger decides
-- whether this runs.

ALTER TABLE dev_control_decision
  ADD COLUMN options          jsonb       NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN recipients       jsonb       NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN answer_option_id text,
  ADD COLUMN answered_by      text,
  ADD COLUMN answered_at      timestamptz,
  ADD CONSTRAINT dev_control_decision_options_check CHECK (jsonb_typeof(options) = 'array'),
  ADD CONSTRAINT dev_control_decision_recipients_check CHECK (jsonb_typeof(recipients) = 'array'),
  ADD CONSTRAINT dev_control_decision_answer_check CHECK (
    (answer_option_id IS NULL AND answered_by IS NULL AND answered_at IS NULL)
    OR (answer_option_id IS NOT NULL AND answered_by IS NOT NULL AND answered_at IS NOT NULL
        AND status <> 'proposed')
  );
