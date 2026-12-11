-- Claude Sonnet 4.5 was retired on Nov 30, 2026, so every request to it now errors.
-- The CSV Audience Builder listing still names a Sonnet 4.5 model in two steps.
-- Point those steps at Claude Sonnet 5.5.
UPDATE store_listings
SET workflow_data = replace(workflow_data::text, 'claude-sonnet-4-5-20250514', 'claude-sonnet-5-5')::jsonb,
    updated_at = now()
WHERE slug = 'csv-audience-builder'
  AND workflow_data::text LIKE '%claude-sonnet-4-5-20250514%';
