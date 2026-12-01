ALTER TABLE "lab_studies"
    ADD COLUMN "reading_plan_id" TEXT,
    ADD COLUMN "archived_at" TIMESTAMP(3),
    ADD COLUMN "revision" INTEGER NOT NULL DEFAULT 0;

UPDATE "lab_studies" SET "reading_plan_id" = "id" WHERE "pathway" = 'reading-plan';
UPDATE "lab_studies" SET "archived_at" = CURRENT_TIMESTAMP WHERE NOT "active";

CREATE INDEX "lab_studies_reading_plan_id_active_idx" ON "lab_studies"("reading_plan_id", "active");
