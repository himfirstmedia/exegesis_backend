CREATE TABLE "lab_setup_completions" (
    "user_id" TEXT NOT NULL,
    "first_session_id" TEXT NOT NULL,
    "completed_on" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "lab_setup_completions_pkey" PRIMARY KEY ("user_id"),
    CONSTRAINT "lab_setup_completions_user_id_fkey" FOREIGN KEY ("user_id")
        REFERENCES "system_users"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- Preserve the previous contract: starting a first Lab session counts as setup.
INSERT INTO "lab_setup_completions" ("user_id", "first_session_id", "completed_on")
SELECT DISTINCT ON ("user_id") "user_id", "id", "created_on"
FROM "exegesis_sessions"
ORDER BY "user_id", "created_on", "id";
