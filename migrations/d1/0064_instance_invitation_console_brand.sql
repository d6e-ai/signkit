-- Optional OEM console brand for the console invitation note. The value is the
-- console path segment (for example "console") that D6E Auth uses to pick the
-- invitation email brand; the server keeps no brand list. It is kept on the
-- outbox row so retried notes carry the same brand. Existing rows keep NULL,
-- which means the standard console.
ALTER TABLE instance_invitation_delivery_outbox ADD COLUMN console_brand TEXT
  CONSTRAINT instance_invitation_delivery_console_brand_valid CHECK (
    console_brand IS NULL
    OR (
      length(console_brand) BETWEEN 1 AND 40
      AND console_brand NOT GLOB '*[^a-z0-9-]*'
      AND console_brand NOT GLOB '-*'
      AND console_brand NOT GLOB '*-'
    )
  );
