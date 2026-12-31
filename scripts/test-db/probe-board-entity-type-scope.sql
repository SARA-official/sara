-- Disposable Schema V1 APPLY probe only. NEVER a Demo/live fixture script.
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL statement_timeout = '45s';
DO $$ BEGIN
  IF current_database() !~ '^sara_test_rehearsal_' THEN
    RAISE EXCEPTION 'Entity scope probe refuses non-disposable database';
  END IF;
END $$;
INSERT INTO public.tenant (id,name) VALUES
 ('10790000-0000-4000-8000-000000000001','TEST 10.79 scope owner'),
 ('10790000-0000-4000-8000-000000000002','TEST 10.79 scope isolation');
INSERT INTO public.entity_type_definition
 (id,tenant_id,key,name_singular,name_plural,entity_kind,backing_type) VALUES
 ('10790000-0000-4000-8000-000000000020','10790000-0000-4000-8000-000000000002',
 'test_1079_isolation','TEST isolation','TEST isolation','custom','generic_record');
SELECT set_config('app.tenant_id','10790000-0000-4000-8000-000000000001',true),
 set_config('app.is_platform_admin','false',true), set_config('app.tenant_role','admin',true);
SET LOCAL ROLE sara_app;
DO $probe$
DECLARE
 tenant uuid := '10790000-0000-4000-8000-000000000001';
 typ uuid := '10790000-0000-4000-8000-000000000010';
 other_typ uuid := '10790000-0000-4000-8000-000000000011';
 board uuid := '10790000-0000-4000-8000-000000000030';
 second_board uuid := '10790000-0000-4000-8000-000000000031';
 rec uuid := '10790000-0000-4000-8000-000000000040';
 other_rec uuid := '10790000-0000-4000-8000-000000000041';
 scope_id uuid; ref uuid; member uuid; actual integer;
BEGIN
 INSERT INTO public.entity_type_definition
   (id,tenant_id,key,name_singular,name_plural,entity_kind,backing_type) VALUES
   (typ,tenant,'test_1079_scope','TEST scope','TEST scopes','custom','generic_record'),
   (other_typ,tenant,'test_1079_other','TEST other','TEST others','custom','generic_record');
 -- Existing boardless record must be picked up when its Board appears.
 INSERT INTO public.custom_entity_record (id,tenant_id,entity_type_id,title,created_by_type)
 VALUES (rec,tenant,typ,'TEST 10.79 before Board','user');
 INSERT INTO public.task_board(id,tenant_id,name,primary_entity_type_id)
 VALUES (board,tenant,'TEST 10.79 Board',typ);
 SELECT id INTO STRICT scope_id FROM public.board_scope WHERE tenant_id=tenant
   AND board_id=board AND scope_type='entity_type';
 SELECT object_ref.id INTO STRICT ref FROM public.object_ref WHERE tenant_id=tenant
   AND object_type='custom_entity_record' AND object_id=rec;
 SELECT id INTO STRICT member FROM public.board_membership WHERE tenant_id=tenant
   AND board_id=board AND object_ref_id=ref AND is_active;
 IF NOT EXISTS (SELECT 1 FROM public.board_membership_origin WHERE tenant_id=tenant
   AND membership_id=member AND origin_key='scope:'||scope_id::text AND created_by IS NULL) THEN
   RAISE EXCEPTION 'Missing canonical scope origin';
 END IF;
 -- Preserve an existing explicit include; repeat reconcile must neither duplicate nor mutate it.
 INSERT INTO public.board_membership_origin
 (tenant_id,board_id,membership_id,origin_kind,effect,origin_key)
 VALUES(tenant,board,member,'explicit','include','explicit');
 PERFORM public.board_entity_scope_maintain_v1(tenant,board);
 PERFORM public.board_entity_scope_reconcile_v1(tenant,board);
 SELECT count(*) INTO actual FROM public.board_membership WHERE tenant_id=tenant AND board_id=board;
 IF actual<>1 THEN RAISE EXCEPTION 'Duplicate membership: %',actual; END IF;
 SELECT count(*) INTO actual FROM public.board_membership_origin WHERE tenant_id=tenant AND membership_id=member;
 IF actual<>2 THEN RAISE EXCEPTION 'Expected explicit + scope: %',actual; END IF;
 -- Boardless canonical inserts after Board creation (including import provenance) all enroll.
 INSERT INTO public.custom_entity_record (tenant_id,entity_type_id,title,created_by_type)
 VALUES (tenant,typ,'TEST 10.79 agent insert','agent'),
        (tenant,typ,'TEST 10.79 import insert','import'),
        (tenant,typ,'TEST 10.79 type page insert','user');
 SELECT count(*) INTO actual FROM public.board_membership WHERE tenant_id=tenant AND board_id=board AND is_active;
 IF actual<>4 THEN RAISE EXCEPTION 'Expected all 4 records enrolled: %',actual; END IF;
 INSERT INTO public.task_board(id,tenant_id,name,primary_entity_type_id)
 VALUES(second_board,tenant,'TEST 10.79 second Board',typ);
 SELECT count(*) INTO actual FROM public.board_membership WHERE tenant_id=tenant AND board_id=second_board AND is_active;
 IF actual<>4 THEN RAISE EXCEPTION 'Second Board must include all matching records: %',actual; END IF;
 -- Wrong-type records are not enrolled; forged origins must be refused by the same validator.
 INSERT INTO public.custom_entity_record(id,tenant_id,entity_type_id,title,created_by_type)
 VALUES(other_rec,tenant,other_typ,'TEST 10.79 other type','user');
 IF EXISTS (SELECT 1 FROM public.board_membership m JOIN public.object_ref o
   ON o.tenant_id=m.tenant_id AND o.id=m.object_ref_id
   WHERE m.tenant_id=tenant AND m.board_id=board AND o.object_id=other_rec) THEN
   RAISE EXCEPTION 'Wrong entity type leaked onto Board';
 END IF;
 -- A genuinely different future type needs only its ordinary Board row, no new schema/code.
 INSERT INTO public.task_board(id,tenant_id,name,primary_entity_type_id)
 VALUES('10790000-0000-4000-8000-000000000032',tenant,'TEST 10.79 Typ2 Board',other_typ);
 SELECT count(*) INTO actual FROM public.board_membership m JOIN public.object_ref o
   ON o.tenant_id=m.tenant_id AND o.id=m.object_ref_id
   WHERE m.tenant_id=tenant AND m.board_id='10790000-0000-4000-8000-000000000032'
     AND m.is_active AND o.object_id=other_rec;
 IF actual<>1 THEN RAISE EXCEPTION 'Second independent type expected 1/1, got %',actual; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.board_scope WHERE tenant_id=tenant
   AND board_id='10790000-0000-4000-8000-000000000032'
   AND scope_type='entity_type' AND entity_type_id=other_typ)
 THEN RAISE EXCEPTION 'Second independent type missing automatic scope'; END IF;
 BEGIN
   INSERT INTO public.board_scope(tenant_id,board_id,scope_type,entity_type_id)
   VALUES(tenant,board,'entity_type','10790000-0000-4000-8000-000000000020');
   RAISE EXCEPTION 'Cross-tenant scope unexpectedly accepted';
 EXCEPTION WHEN check_violation OR foreign_key_violation THEN NULL; END;
 BEGIN
   INSERT INTO public.board_scope(tenant_id,board_id,scope_type)
   VALUES(tenant,board,'entity_type');
   RAISE EXCEPTION 'Untargeted scope unexpectedly accepted';
 EXCEPTION WHEN check_violation THEN NULL; END;
 -- Archive removes only the scope reason, and restore re-enrolls through the same ref hook.
 UPDATE public.custom_entity_record SET archived_at=now() WHERE tenant_id=tenant AND id=rec;
 IF EXISTS(SELECT 1 FROM public.board_membership_origin WHERE tenant_id=tenant
   AND membership_id=member AND origin_kind='scope') THEN RAISE EXCEPTION 'Stale archived scope origin'; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.board_membership_origin WHERE tenant_id=tenant
   AND membership_id=member AND origin_kind='explicit') THEN RAISE EXCEPTION 'Explicit origin lost'; END IF;
 UPDATE public.custom_entity_record SET archived_at=NULL WHERE tenant_id=tenant AND id=rec;
 IF NOT EXISTS(SELECT 1 FROM public.board_membership_origin WHERE tenant_id=tenant
   AND membership_id=member AND origin_kind='scope') THEN RAISE EXCEPTION 'Restore did not enroll'; END IF;
 -- Existing explicit exclusion wins; never silently undo a user's explicit decision.
 UPDATE public.board_membership_origin SET effect='exclude'
 WHERE tenant_id=tenant AND membership_id=member AND origin_kind='explicit';
 PERFORM public.board_entity_scope_reconcile_v1(tenant,board);
 IF EXISTS(SELECT 1 FROM public.board_membership WHERE tenant_id=tenant AND id=member AND is_active)
 THEN RAISE EXCEPTION 'Scope overrode explicit exclusion'; END IF;
 -- Managed scopes follow Board lifecycle, but explicit origins are retained.
 UPDATE public.task_board SET archived_at=now() WHERE tenant_id=tenant AND id=board;
 IF EXISTS(SELECT 1 FROM public.board_scope WHERE tenant_id=tenant AND board_id=board AND scope_type='entity_type')
 THEN RAISE EXCEPTION 'Archived Board retained managed scope'; END IF;
 UPDATE public.task_board SET archived_at=NULL WHERE tenant_id=tenant AND id=board;
 SELECT count(*) INTO actual FROM public.board_scope WHERE tenant_id=tenant AND board_id=board AND scope_type='entity_type';
 IF actual<>1 THEN RAISE EXCEPTION 'Board restore scope count %',actual; END IF;
 -- Type archive/restore also removes/rebuilds managed scopes on both Boards.
 UPDATE public.entity_type_definition SET status='archived',archived_at=now() WHERE tenant_id=tenant AND id=typ;
 IF EXISTS(SELECT 1 FROM public.board_scope WHERE tenant_id=tenant AND scope_type='entity_type' AND entity_type_id=typ)
 THEN RAISE EXCEPTION 'Archived type retained managed scope'; END IF;
 UPDATE public.entity_type_definition SET status='active',archived_at=NULL WHERE tenant_id=tenant AND id=typ;
 SELECT count(*) INTO actual FROM public.board_scope WHERE tenant_id=tenant AND scope_type='entity_type' AND entity_type_id=typ;
 IF actual<>2 THEN RAISE EXCEPTION 'Type restore scope count %',actual; END IF;
 -- Runtime identity must not bypass tenant isolation through callable helper functions.
 IF EXISTS(SELECT 1 FROM public.entity_type_definition WHERE tenant_id='10790000-0000-4000-8000-000000000002')
 THEN RAISE EXCEPTION 'Runtime cross-tenant SELECT exposed rows'; END IF;
 RAISE NOTICE 'PASS entity scope: existing/new/agent/import records, 2 Boards, dedup, explicit precedence, archive/restore, tenant deny';
END;
$probe$;
ROLLBACK;
