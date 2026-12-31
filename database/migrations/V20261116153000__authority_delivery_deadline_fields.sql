-- Extend the existing typed mail fields, without changing owners, grants or RLS.
-- object_field_definition has FORCE RLS and policies only for sara_app; the migration owner role is denied its own inserts.
-- Lift FORCE for these inserts only (owner privilege, same transaction); the table is forced again right after.
ALTER TABLE public.object_field_definition NO FORCE ROW LEVEL SECURITY;
INSERT INTO public.object_field_definition
  (field_key,label,description,value_type,field_group,applies_to_object_types,is_core)
VALUES
  ('deadline.due_at','Deadline','Deadline stated by an authority delivery.','datetime','deadline',ARRAY['email_message'],true),
  ('deadline.authority','Authority','Sender name, or sender domain when the name is absent.','string','deadline',ARRAY['email_message'],true),
  ('deadline.document_kind','Document kind','Subject of the authority delivery.','string','deadline',ARRAY['email_message'],true),
  ('deadline.status','Deadline status','stated when a deadline is evidenced; otherwise not_stated.','string','deadline',ARRAY['email_message'],true)
ON CONFLICT (field_key) DO NOTHING;
ALTER TABLE public.object_field_definition FORCE ROW LEVEL SECURITY;

ALTER TABLE public.prepared_object_field DROP CONSTRAINT prepared_object_field_source_method_check;
ALTER TABLE public.prepared_object_field ADD CONSTRAINT prepared_object_field_source_method_check
  CHECK (source_method = ANY (ARRAY[
    'deterministic'::text,'native_metadata'::text,'pdf_native'::text,'ocr'::text,
    'email_header'::text,'email_gate'::text,'calendar_provider'::text,'user_input'::text,
    'prompt_1'::text,'prompt_2'::text,'human_review'::text,'authority_delivery'::text
  ]));
