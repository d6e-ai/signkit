-- PostgreSQL parity for migrations/d1/0064_instance_invitation_console_brand.sql.
-- Optional OEM console brand for the console invitation note. The value is the
-- console path segment (for example "console") that D6E Auth uses to pick the
-- invitation email brand; the server keeps no brand list. It is kept on the
-- outbox row so retried notes carry the same brand. Existing rows keep NULL,
-- which means the standard console.
ALTER TABLE instance_invitation_delivery_outbox ADD COLUMN console_brand text;

ALTER TABLE instance_invitation_delivery_outbox
  ADD CONSTRAINT instance_invitation_delivery_console_brand_valid CHECK (
    console_brand IS NULL
    OR console_brand ~ '^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$'
  );
