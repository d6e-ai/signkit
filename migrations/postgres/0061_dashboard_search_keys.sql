-- PostgreSQL parity for migrations/d1/0065_dashboard_search_keys.sql (#236).
-- Derived columns store locale-neutral NFC-normalized lowercase text computed
-- by the application so D1/SQLite and PostgreSQL match identically across
-- accented Latin, Japanese, mixed scripts, and Turkish dotted/dotless I.
ALTER TABLE envelope ADD COLUMN title_search text COLLATE "C";
ALTER TABLE recipient ADD COLUMN name_search text COLLATE "C";
ALTER TABLE recipient_signer_change_command ADD COLUMN new_name_search text COLLATE "C";

-- Backfill printable ASCII rows immediately using C-collation lower() so
-- database locale settings (such as tr_TR.UTF-8) cannot alter ASCII folding.
-- Rows containing non-ASCII or control characters remain NULL for the portable
-- Unicode backfill to populate with identical NFC case-folded keys.
UPDATE envelope
SET title_search = lower(title COLLATE "C")
WHERE title_search IS NULL
  AND title COLLATE "C" ~ '\A[ -~]*\Z';

UPDATE recipient
SET name_search = lower(name COLLATE "C")
WHERE name_search IS NULL
  AND name COLLATE "C" ~ '\A[ -~]*\Z';

-- Partial indexes keep bounded backfill discovery fast while shrinking to zero
-- once all pre-migration rows are populated.
CREATE INDEX envelope_title_search_backfill
  ON envelope(id)
  WHERE title_search IS NULL;

CREATE INDEX recipient_name_search_backfill
  ON recipient(id)
  WHERE name_search IS NULL;

-- Rolling-deploy safety: if an older application process updates recipient.name
-- without updating recipient.name_search, clear name_search to NULL so reads
-- immediately use the live-name fallback and the backfill repopulates it.
CREATE OR REPLACE FUNCTION recipient_invalidate_stale_name_search() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.name IS DISTINCT FROM OLD.name
     AND NEW.name_search IS NOT DISTINCT FROM OLD.name_search THEN
    NEW.name_search := NULL;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS recipient_invalidate_stale_name_search ON recipient;
CREATE TRIGGER recipient_invalidate_stale_name_search
  BEFORE UPDATE OF name ON recipient
  FOR EACH ROW EXECUTE FUNCTION recipient_invalidate_stale_name_search();
