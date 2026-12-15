BEGIN;
-- Strong's identifiers are canonicalized (uppercase, no leading zeros) before
-- persistence. Keep optional disambiguating suffix letters allowed so valid
-- variants such as H3045A do not fail the table constraint at save time.
ALTER TABLE "strongs_identifiers" DROP CONSTRAINT "strongs_identifiers_valid_id";
ALTER TABLE "strongs_identifiers" ADD CONSTRAINT "strongs_identifiers_valid_id"
  CHECK ("id" ~ '^[HG][1-9][0-9]*[A-Z]?$');
COMMIT;
