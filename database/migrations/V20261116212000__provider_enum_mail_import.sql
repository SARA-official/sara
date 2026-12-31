-- Read-only Outlook archives retain provenance without a connected mailbox.
ALTER TYPE public.provider_enum ADD VALUE IF NOT EXISTS 'mail_import';
