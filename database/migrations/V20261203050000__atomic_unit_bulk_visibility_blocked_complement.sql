-- (Entwurf Planer 03.12.2026): Bulk-Sichtbarkeit der Wissenstabellen als Komplement der gesperrten Einheiten.
-- Messung internal notes Bisher rechnet jede Tabellenreferenz einer Anweisung
-- im Modus app.atomic_unit_visibility_mode = 'bulk' atomic_unit_visible_set_v1() neu: alle ~20.000 Einheiten des Mandanten
-- minus gesperrte, 56 bis 68 ms je Referenz, davon zwei Zweige ohne passenden Index (Bereich 25 bis 35 ms, Belege 18 bis 27 ms).
-- Neu: die Policy prueft im Bulk-Zweig nur noch, dass die Einheit NICHT unter den gesperrten Einheiten des Mandanten ist.
-- Gleichwertig, weil (1) jede Policy zusaetzlich app_current_tenant_id() = tenant_id verlangt, (2) jede gepruefte Einheit
-- per zusammengesetztem FK (tenant_id, workspace_key, unit_id) NOT DEFERRABLE in atomic_unit existiert, (3) die Menge keine
-- NULL enthaelt (alle Spalten NOT NULL) und die geprueften Spalten NOT NULL sind (Kopf: current_unit_id IS NULL vorab).
-- Die Sperrregel selbst (Subjekt, Bereich, Wert, Quellen, Belege in object_ref geloescht oder no_ai_usage) ist dieselbe wie in
-- atomic_unit_visible_set_v1() (V20261120030100); je Bezugsspalte ein Indexzugriff je gesperrtem Bezug (LATERAL ... OFFSET 0),
-- weil der Planer sonst wegen falscher Schaetzung (3.549 statt 29 Zeilen) den ganzen Mandanten liest. Scalar-Zweig, INSERT/UPDATE-Policies,
-- restriktive Policies, Kandidaten-Policies, Signatur und Rechte von atomic_unit_visible_set_v1() bleiben unveraendert.
-- Rueckbau: rollback-S116.sql (sechs alte USING-Texte, alter Koerper von atomic_unit_visible_set_v1(), dann DROP FUNCTION
-- ohne CASCADE, dann DROP INDEX).
-- The maintainer baut beide Indizes vor dem Aufspielen auf Demo CONCURRENTLY (Muster V20261120030100):
--   CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_atomic_unit_scope_ref_v1 ON public.atomic_unit (tenant_id, primary_scope_object_ref_id) INCLUDE (workspace_key, id);
--   CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_atomic_unit_evidence_ref_v1 ON public.atomic_unit_evidence (tenant_id, evidence_object_ref_id) INCLUDE (workspace_key, unit_id);
SET LOCAL lock_timeout = '2s';
SET LOCAL search_path TO 'pg_catalog', 'public', 'pg_temp';

CREATE INDEX IF NOT EXISTS idx_atomic_unit_scope_ref_v1
  ON public.atomic_unit (tenant_id, primary_scope_object_ref_id) INCLUDE (workspace_key, id);
CREATE INDEX IF NOT EXISTS idx_atomic_unit_evidence_ref_v1
  ON public.atomic_unit_evidence (tenant_id, evidence_object_ref_id) INCLUDE (workspace_key, unit_id);

CREATE FUNCTION public.atomic_unit_blocked_unit_set_v1()
 RETURNS TABLE (tenant_id uuid, workspace_key uuid, unit_id uuid)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public'
 ROWS 100
AS $atomic_unit_blocked_unit_set_v1$
  WITH blocked_refs AS MATERIALIZED (
    SELECT r.id FROM public.object_ref r
    WHERE r.tenant_id = public.app_current_tenant_id()
      AND (r.deleted_at IS NOT NULL OR r.no_ai_usage)
  )
  SELECT u.tenant_id, u.workspace_key, u.id FROM blocked_refs b CROSS JOIN LATERAL (SELECT u.tenant_id, u.workspace_key, u.id FROM public.atomic_unit u WHERE u.tenant_id = public.app_current_tenant_id() AND u.subject_object_ref_id = b.id OFFSET 0) u
  UNION SELECT u.tenant_id, u.workspace_key, u.id FROM blocked_refs b CROSS JOIN LATERAL (SELECT u.tenant_id, u.workspace_key, u.id FROM public.atomic_unit u WHERE u.tenant_id = public.app_current_tenant_id() AND u.primary_scope_object_ref_id = b.id OFFSET 0) u
  UNION SELECT u.tenant_id, u.workspace_key, u.id FROM blocked_refs b CROSS JOIN LATERAL (SELECT u.tenant_id, u.workspace_key, u.id FROM public.atomic_unit u WHERE u.tenant_id = public.app_current_tenant_id() AND u.value_object_ref_id = b.id OFFSET 0) u
  UNION SELECT s.tenant_id, s.workspace_key, s.unit_id FROM blocked_refs b CROSS JOIN LATERAL (SELECT s.tenant_id, s.workspace_key, s.unit_id FROM public.atomic_unit_derivation_source s WHERE s.tenant_id = public.app_current_tenant_id() AND s.source_object_ref_id = b.id OFFSET 0) s
  UNION SELECT e.tenant_id, e.workspace_key, e.unit_id FROM blocked_refs b CROSS JOIN LATERAL (SELECT e.tenant_id, e.workspace_key, e.unit_id FROM public.atomic_unit_evidence e WHERE e.tenant_id = public.app_current_tenant_id() AND e.evidence_object_ref_id = b.id OFFSET 0) e
$atomic_unit_blocked_unit_set_v1$;

ALTER FUNCTION public.atomic_unit_blocked_unit_set_v1() OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.atomic_unit_blocked_unit_set_v1() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.atomic_unit_blocked_unit_set_v1() TO sara_app;

-- Eine Sperrregel: atomic_unit_visible_set_v1() (direkt genutzt in atomicUnitRelink.ts) liest dieselbe Menge.
CREATE OR REPLACE FUNCTION public.atomic_unit_visible_set_v1()
 RETURNS TABLE (tenant_id uuid, workspace_key uuid, unit_id uuid)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public'
AS $atomic_unit_visible_set_v1$
  SELECT p.tenant_id, p.workspace_key, p.id FROM public.atomic_unit p
  WHERE p.tenant_id = public.app_current_tenant_id()
    AND NOT ((p.tenant_id, p.workspace_key, p.id) IN (SELECT b.tenant_id, b.workspace_key, b.unit_id FROM public.atomic_unit_blocked_unit_set_v1() b))
$atomic_unit_visible_set_v1$;

ALTER POLICY sara_app_atomic_unit_select ON public.atomic_unit USING (
  (app_current_tenant_id() = tenant_id)
  AND CASE WHEN ((SELECT current_setting('app.atomic_unit_visibility_mode'::text, true)) = 'bulk'::text)
    THEN NOT ((tenant_id, workspace_key, id) IN (SELECT b.tenant_id, b.workspace_key, b.unit_id FROM public.atomic_unit_blocked_unit_set_v1() b(tenant_id, workspace_key, unit_id)))
    ELSE NOT EXISTS (SELECT 1 FROM public.atomic_unit_blocked_ref_use_v1 blocked
    WHERE blocked.tenant_id = atomic_unit.tenant_id AND blocked.workspace_key = atomic_unit.workspace_key AND blocked.unit_id = atomic_unit.id OFFSET 0) END
);
ALTER POLICY sara_app_atomic_unit_select ON public.atomic_unit_assessment USING (
  (app_current_tenant_id() = tenant_id)
  AND CASE WHEN ((SELECT current_setting('app.atomic_unit_visibility_mode'::text, true)) = 'bulk'::text)
    THEN NOT ((tenant_id, workspace_key, unit_id) IN (SELECT b.tenant_id, b.workspace_key, b.unit_id FROM public.atomic_unit_blocked_unit_set_v1() b(tenant_id, workspace_key, unit_id)))
    ELSE NOT EXISTS (SELECT 1 FROM public.atomic_unit_blocked_ref_use_v1 blocked
    WHERE blocked.tenant_id = atomic_unit_assessment.tenant_id AND blocked.workspace_key = atomic_unit_assessment.workspace_key AND blocked.unit_id = atomic_unit_assessment.unit_id OFFSET 0) END
);
ALTER POLICY sara_app_atomic_unit_select ON public.atomic_unit_transition USING (
  (app_current_tenant_id() = tenant_id)
  AND CASE WHEN ((SELECT current_setting('app.atomic_unit_visibility_mode'::text, true)) = 'bulk'::text)
    THEN NOT ((tenant_id, workspace_key, unit_id) IN (SELECT b.tenant_id, b.workspace_key, b.unit_id FROM public.atomic_unit_blocked_unit_set_v1() b(tenant_id, workspace_key, unit_id)))
    ELSE NOT EXISTS (SELECT 1 FROM public.atomic_unit_blocked_ref_use_v1 blocked
    WHERE blocked.tenant_id = atomic_unit_transition.tenant_id AND blocked.workspace_key = atomic_unit_transition.workspace_key AND blocked.unit_id = atomic_unit_transition.unit_id OFFSET 0) END
);
ALTER POLICY sara_app_atomic_unit_select ON public.atomic_unit_derivation_source USING (
  (app_current_tenant_id() = tenant_id)
  AND CASE WHEN ((SELECT current_setting('app.atomic_unit_visibility_mode'::text, true)) = 'bulk'::text)
    THEN NOT ((tenant_id, workspace_key, unit_id) IN (SELECT b.tenant_id, b.workspace_key, b.unit_id FROM public.atomic_unit_blocked_unit_set_v1() b(tenant_id, workspace_key, unit_id)))
    ELSE NOT EXISTS (SELECT 1 FROM public.atomic_unit_blocked_ref_use_v1 blocked
    WHERE blocked.tenant_id = atomic_unit_derivation_source.tenant_id AND blocked.workspace_key = atomic_unit_derivation_source.workspace_key AND blocked.unit_id = atomic_unit_derivation_source.unit_id OFFSET 0) END
  AND NOT (source_object_ref_id IN (SELECT blocked_ref.object_ref_id FROM public.atomic_unit_blocked_object_ref_set_v1() blocked_ref(object_ref_id)))
);
ALTER POLICY sara_app_atomic_unit_select ON public.atomic_unit_evidence USING (
  (app_current_tenant_id() = tenant_id)
  AND CASE WHEN ((SELECT current_setting('app.atomic_unit_visibility_mode'::text, true)) = 'bulk'::text)
    THEN NOT ((tenant_id, workspace_key, unit_id) IN (SELECT b.tenant_id, b.workspace_key, b.unit_id FROM public.atomic_unit_blocked_unit_set_v1() b(tenant_id, workspace_key, unit_id)))
    ELSE NOT EXISTS (SELECT 1 FROM public.atomic_unit_blocked_ref_use_v1 blocked
    WHERE blocked.tenant_id = atomic_unit_evidence.tenant_id AND blocked.workspace_key = atomic_unit_evidence.workspace_key AND blocked.unit_id = atomic_unit_evidence.unit_id OFFSET 0) END
  AND NOT (evidence_object_ref_id IN (SELECT blocked_ref.object_ref_id FROM public.atomic_unit_blocked_object_ref_set_v1() blocked_ref(object_ref_id)))
);
ALTER POLICY sara_app_atomic_unit_select ON public.atomic_unit_head USING (
  (app_current_tenant_id() = tenant_id)
  AND (workspace_key = '00000000-0000-0000-0000-000000000000'::uuid)
  AND NOT (subject_object_ref_id IN (SELECT blocked_ref.object_ref_id FROM public.atomic_unit_blocked_object_ref_set_v1() blocked_ref(object_ref_id)))
  AND NOT (primary_scope_object_ref_id IN (SELECT blocked_ref.object_ref_id FROM public.atomic_unit_blocked_object_ref_set_v1() blocked_ref(object_ref_id)))
  AND ((current_unit_id IS NULL) OR CASE WHEN ((SELECT current_setting('app.atomic_unit_visibility_mode'::text, true)) = 'bulk'::text)
    THEN NOT ((tenant_id, workspace_key, current_unit_id) IN (SELECT b.tenant_id, b.workspace_key, b.unit_id FROM public.atomic_unit_blocked_unit_set_v1() b(tenant_id, workspace_key, unit_id)))
    ELSE NOT EXISTS (SELECT 1 FROM public.atomic_unit_blocked_ref_use_v1 blocked
    WHERE blocked.tenant_id = atomic_unit_head.tenant_id AND blocked.workspace_key = atomic_unit_head.workspace_key AND blocked.unit_id = atomic_unit_head.current_unit_id OFFSET 0) END)
);
