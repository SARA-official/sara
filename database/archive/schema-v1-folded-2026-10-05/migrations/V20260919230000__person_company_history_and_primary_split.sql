-- M8 (Contacts plan C061/W08-A1; decisions E1 and E2 by the dev orchestrator, 2026-09-19).
--
-- E1: `person_company.is_primary` carried two meanings. The contacts side ("this person's primary
-- employer": list order, detail `primary_company`, contact creation, relationship writes) clears
-- only the same person's other rows; the company side (`CompanyService.addPerson/updatePerson`,
-- the company page's "primary contact" star) cleared it for every other person at that company.
-- Each side silently undid the other. Measured 2026-09-19 over all tenants: 46 rows in 3 tenants,
-- 1 company with more than one current primary row, 0 people with more than one.
-- `is_primary` keeps the person meaning; the company meaning moves to the new column
-- `is_company_primary_contact`. Nothing is carried over: a row's `is_primary` may have been set by
-- the person side, and copying it would invent a primary contact nobody chose. Companies start
-- without a primary contact until someone sets one (the one ambiguous company is named in the
-- migration report, not here).
--
-- E2: `UNIQUE (person_id, company_id)` forbade re-joining a former employer. It becomes a partial
-- unique over current rows, so an ended employment stays as history and a new one can start.
-- Preflight (read-only, platform context, all tenants): 0 current duplicates per person and
-- company, 0 people with two current primary rows, 0 NULLs in is_current/is_primary — every index
-- below builds on today's data.
--
-- Core detects the new column and index at runtime and keeps re-joining and the company primary
-- contact on their old behaviour until both exist. `contact_company` is a security-invoker view
-- over the table with an explicit column list; it is replaced with the same columns in the same
-- order plus the new one at the end, so its grants stay.

ALTER TABLE public.person_company
  ADD COLUMN is_company_primary_contact boolean NOT NULL DEFAULT false;

ALTER TABLE public.person_company DROP CONSTRAINT person_company_person_id_company_id_key;

CREATE UNIQUE INDEX person_company_current_once_idx
  ON public.person_company (person_id, company_id) WHERE is_current IS TRUE;

CREATE UNIQUE INDEX person_company_person_primary_once_idx
  ON public.person_company (person_id) WHERE is_primary IS TRUE AND is_current IS TRUE;

CREATE UNIQUE INDEX person_company_company_primary_contact_once_idx
  ON public.person_company (company_id) WHERE is_company_primary_contact AND is_current IS TRUE;

CREATE OR REPLACE VIEW public.contact_company WITH (security_invoker = 'true') AS
 SELECT id,
    person_id AS contact_id,
    company_id,
    role_title,
    department,
    email,
    phone,
    is_primary,
    is_current,
    started_at,
    ended_at,
    tenant_id,
    created_at,
    updated_at,
    is_company_primary_contact
   FROM public.person_company;
