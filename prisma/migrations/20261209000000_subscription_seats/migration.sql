ALTER TABLE "system_users" ADD COLUMN "subscription_seat_limit" INTEGER NOT NULL DEFAULT 0;

CREATE TABLE "subscription_seats" (
    "id" TEXT NOT NULL,
    "owner_id" TEXT NOT NULL,
    "subscription_id" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "member_id" TEXT,
    "invited_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "accepted_at" TIMESTAMP(3),
    CONSTRAINT "subscription_seats_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "subscription_seats_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "system_users"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "subscription_seats_member_id_fkey" FOREIGN KEY ("member_id") REFERENCES "system_users"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "subscription_seats_member_id_key" ON "subscription_seats"("member_id");
CREATE UNIQUE INDEX "subscription_seats_subscription_id_email_key" ON "subscription_seats"("subscription_id", "email");
CREATE INDEX "subscription_seats_email_idx" ON "subscription_seats"("email");
