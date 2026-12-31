-- Read-only iCloud calendar accounts use the existing provider provenance contract.
ALTER TYPE public.provider_enum ADD VALUE IF NOT EXISTS 'caldav';
