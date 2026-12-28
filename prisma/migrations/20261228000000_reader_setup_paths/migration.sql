ALTER TABLE "lab_setup_completions"
  ALTER COLUMN "first_session_id" DROP NOT NULL,
  ADD COLUMN "path" TEXT NOT NULL DEFAULT 'lab',
  ADD COLUMN "preferences" JSONB,
  ADD CONSTRAINT "setup_path_session" CHECK (
    ("path" = 'lab' AND "first_session_id" IS NOT NULL) OR
    ("path" IN ('read', 'plan') AND "first_session_id" IS NULL)
  );

ALTER TABLE "user_plan_progress"
  ADD COLUMN "reading_days" INTEGER[] NOT NULL DEFAULT ARRAY[]::INTEGER[],
  ADD COLUMN "readings_per_day" INTEGER NOT NULL DEFAULT 1 CHECK ("readings_per_day" BETWEEN 1 AND 3);
