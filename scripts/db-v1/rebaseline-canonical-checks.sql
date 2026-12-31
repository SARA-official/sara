-- Included by scripts/db-v1/rebaseline-registration.sql inside its transaction, as
-- sara_migration_admin (owner of all four tables). Re-baselining 2026-10-05.
--
-- pg_dump is not a fixed point for a CHECK whose stored tree is a left-nested AND
-- (`(a AND b) AND c`, typically from BETWEEN or a parenthesised group): re-parsing the dumped
-- text flattens it to `a AND b AND c`. Measured on the rehearsal: these 8 constraints are the ONLY
-- difference between a migrated cluster and a fresh build from the new baseline (89,111 inventory
-- lines, 8 differ; cluster contract identical; each pair is identical once parentheses are
-- removed). Re-creating them in the flattened form is semantically a no-op (AND is associative in
-- SQL three-valued logic) and makes db:verify exact on the re-registered cluster.
-- Each is re-added NOT VALID and then validated, so existing rows are re-checked, not trusted.
-- Generated from the rehearsal inventories (ab-constraint-diffs.json); do not hand-edit.
ALTER TABLE "public"."agent_subprocess_late_result" DROP CONSTRAINT "agent_subprocess_late_result_cancellation_correlation_id_ck", ADD CONSTRAINT "agent_subprocess_late_result_cancellation_correlation_id_ck" CHECK ((("char_length"("cancellation_correlation_id") >= 1) AND ("char_length"("cancellation_correlation_id") <= 1024) AND ("cancellation_correlation_id" = "btrim"("cancellation_correlation_id")))) NOT VALID;
ALTER TABLE "public"."agent_subprocess_late_result" VALIDATE CONSTRAINT "agent_subprocess_late_result_cancellation_correlation_id_ck";
ALTER TABLE "public"."agent_subprocess_late_result" DROP CONSTRAINT "agent_subprocess_late_result_cancellation_idempotency_key_ck", ADD CONSTRAINT "agent_subprocess_late_result_cancellation_idempotency_key_ck" CHECK ((("char_length"("cancellation_idempotency_key") >= 1) AND ("char_length"("cancellation_idempotency_key") <= 256) AND ("cancellation_idempotency_key" = "btrim"("cancellation_idempotency_key")))) NOT VALID;
ALTER TABLE "public"."agent_subprocess_late_result" VALIDATE CONSTRAINT "agent_subprocess_late_result_cancellation_idempotency_key_ck";
ALTER TABLE "public"."agent_subprocess_late_result" DROP CONSTRAINT "agent_subprocess_late_result_dispatch_correlation_id_ck", ADD CONSTRAINT "agent_subprocess_late_result_dispatch_correlation_id_ck" CHECK ((("char_length"("dispatch_correlation_id") >= 1) AND ("char_length"("dispatch_correlation_id") <= 256) AND ("dispatch_correlation_id" = "btrim"("dispatch_correlation_id")))) NOT VALID;
ALTER TABLE "public"."agent_subprocess_late_result" VALIDATE CONSTRAINT "agent_subprocess_late_result_dispatch_correlation_id_ck";
ALTER TABLE "public"."agent_subprocess_late_result" DROP CONSTRAINT "agent_subprocess_late_result_idempotency_key_ck", ADD CONSTRAINT "agent_subprocess_late_result_idempotency_key_ck" CHECK ((("char_length"("idempotency_key") >= 1) AND ("char_length"("idempotency_key") <= 256) AND ("idempotency_key" = "btrim"("idempotency_key")))) NOT VALID;
ALTER TABLE "public"."agent_subprocess_late_result" VALIDATE CONSTRAINT "agent_subprocess_late_result_idempotency_key_ck";
ALTER TABLE "public"."atomic_unit_au8_readiness" DROP CONSTRAINT "atomic_unit_au8_readiness_request_check", ADD CONSTRAINT "atomic_unit_au8_readiness_request_check" CHECK ((("length"("request_id") >= 1) AND ("length"("request_id") <= 200) AND (("length"("actor_id") >= 1) AND ("length"("actor_id") <= 200)))) NOT VALID;
ALTER TABLE "public"."atomic_unit_au8_readiness" VALIDATE CONSTRAINT "atomic_unit_au8_readiness_request_check";
ALTER TABLE "public"."decision_observation" DROP CONSTRAINT "decision_observation_identity_bounds_check", ADD CONSTRAINT "decision_observation_identity_bounds_check" CHECK ((("char_length"("idempotency_key") >= 1) AND ("char_length"("idempotency_key") <= 300) AND ("idempotency_key" = "btrim"("idempotency_key")) AND ("capture_hash" ~ '^[a-f0-9]{64}$'::"text") AND ("schema_version" >= 1))) NOT VALID;
ALTER TABLE "public"."decision_observation" VALIDATE CONSTRAINT "decision_observation_identity_bounds_check";
ALTER TABLE "public"."decision_observation" DROP CONSTRAINT "decision_observation_prediction_bounds_check", ADD CONSTRAINT "decision_observation_prediction_bounds_check" CHECK (((("prediction_confidence" IS NULL) OR (("prediction_confidence" >= (0.0)::double precision) AND ("prediction_confidence" <= (1.0)::double precision))) AND (("decision_context_hash" IS NULL) OR ("decision_context_hash" ~ '^[a-f0-9]{64}$'::"text")) AND (("prediction_model_version" IS NULL) OR (("char_length"("prediction_model_version") >= 1) AND ("char_length"("prediction_model_version") <= 128) AND ("prediction_model_version" ~ '^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$'::"text"))))) NOT VALID;
ALTER TABLE "public"."decision_observation" VALIDATE CONSTRAINT "decision_observation_prediction_bounds_check";
ALTER TABLE "public"."plugin_secret" DROP CONSTRAINT "plugin_secret_ciphertext_check", ADD CONSTRAINT "plugin_secret_ciphertext_check" CHECK ((("char_length"("ciphertext") >= 40) AND ("char_length"("ciphertext") <= 32768) AND ("ciphertext" ~ '^(sara-general:v1:[A-Za-z0-9][A-Za-z0-9._-]{0,63}:)?[A-Za-z0-9+/]+={0,2}$'::"text"))) NOT VALID;
ALTER TABLE "public"."plugin_secret" VALIDATE CONSTRAINT "plugin_secret_ciphertext_check";
