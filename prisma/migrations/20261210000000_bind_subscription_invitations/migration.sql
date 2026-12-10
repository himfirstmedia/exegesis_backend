ALTER TABLE "subscription_seats" ADD COLUMN "invited_user_id" TEXT;

UPDATE "subscription_seats" AS seat
SET "invited_user_id" = account."id"
FROM "system_users" AS account
WHERE seat."accepted_at" IS NULL
  AND seat."email" = account."email"
  AND account."account_status" = 'active';

ALTER TABLE "subscription_seats" ADD CONSTRAINT "subscription_seats_invited_user_id_fkey"
    FOREIGN KEY ("invited_user_id") REFERENCES "system_users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE INDEX "subscription_seats_invited_user_id_idx" ON "subscription_seats"("invited_user_id");
