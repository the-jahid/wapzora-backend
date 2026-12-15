-- Appointment Booking (2026-12-03): a switch and the owner's booking
-- instructions on each chat agent, and the appointments its chats book.
-- Off by default, so every existing agent is unchanged.
--
-- Additive only: safe while the previous instance still serves (see
-- src/migrate.ts), which never reads or writes these. IF NOT EXISTS so it can
-- be applied ahead of the deploy.
ALTER TABLE "chat_agents"
  ADD COLUMN IF NOT EXISTS "appointments_enabled" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "appointment_instructions" TEXT NOT NULL DEFAULT '';

CREATE TABLE IF NOT EXISTS "appointments" (
    "id" TEXT NOT NULL DEFAULT (gen_random_uuid())::text,
    "user_id" TEXT NOT NULL REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "agent_id" TEXT REFERENCES "chat_agents"("id") ON DELETE SET NULL ON UPDATE CASCADE,
    "conversation_id" TEXT REFERENCES "chat_conversations"("id") ON DELETE SET NULL ON UPDATE CASCADE,
    "customer_name" TEXT NOT NULL,
    "phone" TEXT NOT NULL DEFAULT '',
    "service" TEXT NOT NULL DEFAULT '',
    "starts_at" TIMESTAMPTZ NOT NULL,
    "duration_minutes" INTEGER NOT NULL DEFAULT 30,
    "time_zone" TEXT NOT NULL DEFAULT 'UTC',
    "note" TEXT NOT NULL DEFAULT '',
    "status" TEXT NOT NULL DEFAULT 'confirmed',
    "booked_by" TEXT NOT NULL DEFAULT 'ai',
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY ("id"),
    CONSTRAINT "appointments_status_check"
      CHECK ("status" IN ('confirmed', 'cancelled', 'completed', 'no_show')),
    CONSTRAINT "appointments_booked_by_check"
      CHECK ("booked_by" IN ('ai', 'owner')),
    CONSTRAINT "appointments_duration_check"
      CHECK ("duration_minutes" BETWEEN 5 AND 1440)
);

CREATE INDEX IF NOT EXISTS "appointments_user_id_starts_at_idx"
  ON "appointments" ("user_id", "starts_at");
CREATE INDEX IF NOT EXISTS "appointments_conversation_id_starts_at_idx"
  ON "appointments" ("conversation_id", "starts_at");

ALTER TABLE "appointments" ENABLE ROW LEVEL SECURITY;
