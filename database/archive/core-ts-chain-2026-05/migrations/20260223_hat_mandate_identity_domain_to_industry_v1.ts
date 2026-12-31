/**
 * Migration: Hat Mandate Identity domain->industry v1
 *
 * Rewrites legacy mandate.identity payloads in hat_meta so company.domain
 * is migrated into company.industry and domain is removed.
 */

export const up = `
UPDATE hat_meta
SET value_json = jsonb_set(
  value_json,
  '{company}',
  CASE
    WHEN jsonb_typeof(value_json->'company') <> 'object' THEN value_json->'company'
    WHEN (value_json->'company' ? 'industry') THEN (value_json->'company') - 'domain'
    WHEN (value_json->'company' ? 'domain') THEN jsonb_set(
      (value_json->'company') - 'domain',
      '{industry}',
      value_json->'company'->'domain',
      true
    )
    ELSE value_json->'company'
  END,
  true
)
WHERE key = 'mandate.identity'
  AND jsonb_typeof(value_json) = 'object'
  AND (value_json ? 'company')
  AND jsonb_typeof(value_json->'company') = 'object'
  AND (value_json->'company' ? 'domain');
`

export const down = `
UPDATE hat_meta
SET value_json = jsonb_set(
  value_json,
  '{company}',
  CASE
    WHEN jsonb_typeof(value_json->'company') <> 'object' THEN value_json->'company'
    WHEN (value_json->'company' ? 'domain') THEN value_json->'company'
    WHEN (value_json->'company' ? 'industry') THEN jsonb_set(
      (value_json->'company') - 'industry',
      '{domain}',
      value_json->'company'->'industry',
      true
    )
    ELSE value_json->'company'
  END,
  true
)
WHERE key = 'mandate.identity'
  AND jsonb_typeof(value_json) = 'object'
  AND (value_json ? 'company')
  AND jsonb_typeof(value_json->'company') = 'object'
  AND (value_json->'company' ? 'industry');
`
