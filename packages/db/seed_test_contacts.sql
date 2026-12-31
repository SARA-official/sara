-- Seed Test Contacts for People Page
-- German business context with realistic data

-- First, create a test tenant if none exists
INSERT INTO tenant (id, name, status)
VALUES ('11111111-1111-1111-1111-111111111111', 'Test Tenant', 'active')
ON CONFLICT (id) DO NOTHING;

-- Now insert 15 realistic test contacts
-- Mix of du/Sie formalities, different contexts (investors, founders, collaborators, etc.)

INSERT INTO person (
    tenant_id,
    first_name,
    last_name,
    gender,
    formality,
    linkedin_url,
    contacts,
    notes,
    tags,
    metadata
) VALUES
-- German Business Context - Startup/VC Scene
(
    '11111111-1111-1111-1111-111111111111',
    'Testperson01',
    'Muster01',
    'male',
    'Sie',
    'https://example.invalid/profile/contact01',
    '{"email": "contact01@example.invalid", "phone": "test-phone-14", "role": "Managing Partner"}'::jsonb,
    'Lead investor at Example Ventures. Interested in B2B SaaS.',
    '{"source": ["linkedin"], "relationship": ["investor"], "stage": ["lead"]}'::jsonb,
    '{"source": "linkedin", "first_contact": "2025-01-15"}'::jsonb
),
(
    '11111111-1111-1111-1111-111111111111',
    'Testperson02',
    'Muster02',
    'male',
    'du',
    'https://example.invalid/profile/contact02',
    '{"email": "contact02@example.invalid", "phone": "test-phone-15", "role": "Co-Founder"}'::jsonb,
    'Co-founded Example Company together in 2021. Close friend.',
    '{"source": ["personal"], "relationship": ["collaborator", "friend"], "trust": ["high"]}'::jsonb,
    '{"since": "2021-03-01", "friend": true}'::jsonb
),
(
    '11111111-1111-1111-1111-111111111111',
    'Testperson03',
    'Muster03',
    'female',
    'Sie',
    'https://example.invalid/profile/contact03',
    '{"email": "contact03@example.invalid", "phone": "test-phone-14", "role": "Legal Counsel"}'::jsonb,
    'Corporate law specialist. Met at startup conference.',
    '{"source": ["conference"], "expertise": ["legal"]}'::jsonb,
    '{"conference": "Berlin Tech 2025", "ticket": "VIP"}'::jsonb
),
(
    '11111111-1111-1111-1111-111111111111',
    'Testperson04',
    'Muster04',
    'male',
    'Sie',
    NULL,
    '{"email": "contact04@example.invalid", "phone": "test-phone-14", "role": "Head of Procurement"}'::jsonb,
    'Difficult to reach. Gatekeeper at Example Company. Follow up in February.',
    '{"source": ["referral"], "relationship": ["gatekeeper"], "priority": ["low"]}'::jsonb,
    '{"referred_by": "Testperson02 Muster02", "attempts": 3}'::jsonb
),
(
    '11111111-1111-1111-1111-111111111111',
    'Testperson05',
    'Muster05',
    'female',
    'du',
    'https://example.invalid/profile/contact04',
    '{"email": "contact05@example.invalid", "phone": "test-phone-15", "role": "Product Manager"}'::jsonb,
    'Former colleague at Example Company. Great product sense.',
    '{"source": ["colleague"], "relationship": ["collaborator"], "expertise": ["product"]}'::jsonb,
    '{"former_colleague": true, "company": "Example Company"}'::jsonb
),
(
    '11111111-1111-1111-1111-111111111111',
    'Testperson06',
    'Muster06',
    'male',
    'Sie',
    'https://example.invalid/profile/contact05',
    '{"email": "contact06@example.invalid", "phone": "test-phone-14", "role": "Investment Manager"}'::jsonb,
    'Cold outreach for Series A. Response pending.',
    '{"source": ["cold_outreach"], "relationship": ["prospect"], "stage": ["discovery"]}'::jsonb,
    '{"outreach_date": "2025-01-20", "response": false}'::jsonb
),
(
    '11111111-1111-1111-1111-111111111111',
    'Testperson07',
    'Muster07',
    'female',
    'du',
    'https://example.invalid/profile/contact06',
    '{"email": "contact07@example.invalid", "phone": "test-phone-15", "role": "Creative Director"}'::jsonb,
    'Design partner for multiple projects. Very reliable.',
    '{"source": ["referral"], "relationship": ["collaborator", "designer"], "trust": ["high"]}'::jsonb,
    '{"projects": ["Project Alpha", "Project Beta"], "rating": 5}'::jsonb
),
(
    '11111111-1111-1111-1111-111111111111',
    'Testperson08',
    'Muster08',
    'male',
    'unknown',
    'https://example.invalid/profile/contact07',
    '{"email": "contact08@example.invalid", "role": "CTO"}'::jsonb,
    'Technical founder. Need to establish formality level.',
    '{"source": ["linkedin"], "relationship": ["prospect"]}'::jsonb,
    '{"linkedin_connect": "2025-01-18"}'::jsonb
),
(
    '11111111-1111-1111-1111-111111111111',
    'Testperson09',
    'Muster09',
    'female',
    'Sie',
    'https://example.invalid/profile/contact08',
    '{"email": "contact09@example.invalid", "phone": "test-phone-15", "role": "Head of Innovation"}'::jsonb,
    'Key decision maker at Example Company. Active project ongoing.',
    '{"source": ["referral"], "relationship": ["client"], "priority": ["high"]}'::jsonb,
    '{"project": "Digital Transformation", "value": "€150k"}'::jsonb
),
(
    '11111111-1111-1111-1111-111111111111',
    'Testperson10',
    'Muster10',
    'male',
    'du',
    NULL,
    '{"email": "contact10@example.invalid", "phone": "test-phone-15", "role": "Angel Investor"}'::jsonb,
    'Long-time friend and angel investor. Mentored since 2020.',
    '{"source": ["personal"], "relationship": ["friend", "advisor"], "trust": ["very_high"]}'::jsonb,
    '{"since": "2020-06-01", "investments": 2}'::jsonb
),
(
    '11111111-1111-1111-1111-111111111111',
    'Testperson11',
    'Muster11',
    'female',
    'Sie',
    'https://example.invalid/profile/contact09',
    '{"email": "contact11@example.invalid", "phone": "test-phone-14", "role": "Senior Consultant"}'::jsonb,
    'Introduced by Testperson01 Muster01. Example Consulting background.',
    '{"source": ["referral"], "relationship": ["prospect"], "expertise": ["strategy"]}'::jsonb,
    '{"referred_by": "Testperson01 Muster01", "introduction": "coffee chat"}'::jsonb
),
(
    '11111111-1111-1111-1111-111111111111',
    'Testperson12',
    'Muster12',
    'male',
    'du',
    'https://example.invalid/profile/contact10',
    '{"email": "contact12@example.invalid", "phone": "test-phone-15", "role": "Engineering Lead"}'::jsonb,
    'Study together at TU Berlin. Now at Big Tech Company.',
    '{"source": ["university"], "relationship": ["friend", "colleague"]}'::jsonb,
    '{"university": "TU Berlin", "graduation": "2018"}'::jsonb
),
(
    '11111111-1111-1111-1111-111111111111',
    'Testperson13',
    'Muster13',
    'female',
    'Sie',
    'https://example.invalid/profile/contact11',
    '{"email": "contact13@example.invalid", "phone": "test-phone-14", "role": "Account Director"}'::jsonb,
    'Marketing agency contact. Ongoing campaigns.',
    '{"source": ["vendor"], "relationship": ["vendor"], "expertise": ["marketing"]}'::jsonb,
    '{"retainer": true, "monthly_budget": "€5k"}'::jsonb
),
(
    '11111111-1111-1111-1111-111111111111',
    'Testperson14',
    'Muster14',
    'male',
    'unknown',
    'https://example.invalid/profile/contact12',
    '{"email": "contact14@example.invalid", "role": "Founder"}'::jsonb,
    'Founder at hot new startup. Reached out via LinkedIn.',
    '{"source": ["inbound"], "relationship": ["prospect"], "priority": ["medium"]}'::jsonb,
    '{"inquiry_date": "2025-01-25", "company_stage": "Series A"}'::jsonb
),
(
    '11111111-1111-1111-1111-111111111111',
    'Testperson15',
    'Muster15',
    'female',
    'du',
    'https://example.invalid/profile/contact13',
    '{"email": "contact15@example.invalid", "phone": "test-phone-15", "role": "VP Engineering"}'::jsonb,
    'Former boss at Previous Company. Mentor relationship.',
    '{"source": ["colleague"], "relationship": ["mentor", "former_boss"]}'::jsonb,
    '{"worked_together": ["2019-2022"], "company": "Previous Company"}'::jsonb
)
ON CONFLICT DO NOTHING;

-- Add some person-to-person relationships for testing the social graph
INSERT INTO person_relation (
    person_id,
    related_person_id,
    type,
    weight,
    tenant_id,
    notes
)
SELECT
    p1.id,
    p2.id,
    'introduced_by',
    0.7,
    '11111111-1111-1111-1111-111111111111',
    'Testperson01 introduced Testperson11 - warm introduction'
FROM person p1, person p2
WHERE p1.first_name = 'Testperson11' AND p1.last_name = 'Muster11'
  AND p2.first_name = 'Testperson01' AND p2.last_name = 'Muster01'
  AND p1.tenant_id = '11111111-1111-1111-1111-111111111111'
ON CONFLICT DO NOTHING;

INSERT INTO person_relation (
    person_id,
    related_person_id,
    type,
    weight,
    tenant_id,
    notes
)
SELECT
    p1.id,
    p2.id,
    'collaborator',
    0.9,
    '11111111-1111-1111-1111-111111111111',
    'Co-founded Example Company together'
FROM person p1, person p2
WHERE p1.first_name = 'Testperson02' AND p1.last_name = 'Muster02'
  AND p2.first_name = 'Testperson05' AND p2.last_name = 'Muster05'
  AND p1.tenant_id = '11111111-1111-1111-1111-111111111111'
ON CONFLICT DO NOTHING;

INSERT INTO person_relation (
    person_id,
    related_person_id,
    type,
    weight,
    tenant_id,
    notes
)
SELECT
    p1.id,
    p2.id,
    'gatekeeper_for',
    0.6,
    '11111111-1111-1111-1111-111111111111',
    'Testperson04 is difficult gatekeeper at Example Company'
FROM person p1, person p2
WHERE p1.first_name = 'Testperson04' AND p1.last_name = 'Muster04'
  AND p2.first_name = 'Testperson09' AND p2.last_name = 'Muster09'
  AND p1.tenant_id = '11111111-1111-1111-1111-111111111111'
ON CONFLICT DO NOTHING;

-- Verify insertion
SELECT 'Created' as status, COUNT(*) as count FROM person WHERE tenant_id = '11111111-1111-1111-1111-111111111111';
SELECT 'Relationships' as type, COUNT(*) as count FROM person_relation WHERE tenant_id = '11111111-1111-1111-1111-111111111111';
SELECT first_name, last_name, formality, contacts->>'email' as email, contacts->>'role' as role FROM person WHERE tenant_id = '11111111-1111-1111-1111-111111111111' ORDER BY created_at;
