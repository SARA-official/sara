SET LOCAL lock_timeout = '2s';

-- Extend the existing per-mail record without changing existing verdicts.
ALTER TABLE public.email_index_classification
  ADD COLUMN admission text CHECK (admission IN ('relevant', 'noise', 'unclear')),
  ADD COLUMN admission_reason text CHECK (char_length(admission_reason) BETWEEN 1 AND 200),
  ADD COLUMN kind text CHECK (kind IN ('customer_inquiry', 'existing_business', 'partner_or_peer',
    'vendor_pitch', 'scam_phishing', 'newsletter_marketing', 'automated', 'personal_other')),
  ADD COLUMN deal_direction text CHECK (deal_direction IN ('owner_gets_paid', 'owner_would_pay', 'no_deal', 'fraud')),
  ADD COLUMN individual boolean,
  ADD COLUMN offer_label text CHECK (offer_label IN ('offer', 'fraud')),
  ADD COLUMN offer_confidence double precision CHECK (offer_confidence BETWEEN 0 AND 1),
  ADD COLUMN stage_facts jsonb,
  ADD COLUMN decided_stage smallint CHECK (decided_stage BETWEEN 1 AND 3);

ALTER TABLE public.email_index_classification DROP CONSTRAINT email_index_classification_check;
ALTER TABLE public.email_index_classification ADD CONSTRAINT email_index_classification_check CHECK (
  (class IS NOT NULL AND reason IS NOT NULL AND model IS NOT NULL AND confidence IS NOT NULL
    AND is_inquiry IS NOT NULL AND inquiry_confidence IS NOT NULL
    AND last_error_code IS NULL AND next_retry_at IS NULL)
  OR (class IS NULL AND reason IS NULL AND model IS NULL AND confidence IS NULL
    AND is_inquiry IS NULL AND inquiry_confidence IS NULL
    AND last_error_code IS NOT NULL AND next_retry_at IS NOT NULL)
  OR (admission IS NOT NULL AND admission_reason IS NOT NULL AND decided_stage IN (1, 2)
    AND class IS NULL AND reason IS NULL AND model IS NULL AND confidence IS NULL
    AND is_inquiry IS NULL AND inquiry_confidence IS NULL
    AND last_error_code IS NULL AND next_retry_at IS NULL)
);
