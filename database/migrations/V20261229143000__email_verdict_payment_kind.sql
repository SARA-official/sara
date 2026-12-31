SET LOCAL lock_timeout = '2s';

-- Payments and invoices are their own judged kind. Wider check only; no verdict row changes.
ALTER TABLE public.email_index_classification
  DROP CONSTRAINT email_index_classification_kind_check;
ALTER TABLE public.email_index_classification
  ADD CONSTRAINT email_index_classification_kind_check
  CHECK (kind IN ('customer_inquiry', 'existing_business', 'partner_or_peer', 'vendor_pitch', 'scam_phishing',
    'newsletter_marketing', 'automated', 'personal_other', 'payment_or_invoice')) NOT VALID;
ALTER TABLE public.email_index_classification
  VALIDATE CONSTRAINT email_index_classification_kind_check;
