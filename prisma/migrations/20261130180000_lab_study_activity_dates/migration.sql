ALTER TABLE "lab_studies"
  ADD COLUMN "created_on" TIMESTAMP(3),
  ADD COLUMN "updated_on" TIMESTAMP(3);

-- Preserve known activity dates without inventing creation dates for older studies.
UPDATE "lab_studies" SET "updated_on" = "archived_at" WHERE "archived_at" IS NOT NULL;

ALTER TABLE "lab_studies"
  ALTER COLUMN "created_on" SET DEFAULT CURRENT_TIMESTAMP,
  ALTER COLUMN "updated_on" SET DEFAULT CURRENT_TIMESTAMP;
