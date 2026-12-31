-- Extend the existing artifact output vocabulary without changing existing rows.
ALTER TABLE public.artifact_output DROP CONSTRAINT artifact_output_format_check;
ALTER TABLE public.artifact_output ADD CONSTRAINT artifact_output_format_check
  CHECK (format = ANY (ARRAY['svg'::text, 'png'::text, 'pdf'::text, 'docx'::text, 'pptx'::text, 'xlsx'::text]));
