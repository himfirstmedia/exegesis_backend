BEGIN;

ALTER TABLE "passage_studies" ADD COLUMN "explanation_only" BOOLEAN NOT NULL DEFAULT false;
CREATE UNIQUE INDEX "passage_studies_identity_key"
    ON "passage_studies"("passage_id", "bible_edition_id", "language_code", "explanation_only");
DROP INDEX "passage_studies_passage_id_bible_edition_id_language_code_key";

COMMIT;
