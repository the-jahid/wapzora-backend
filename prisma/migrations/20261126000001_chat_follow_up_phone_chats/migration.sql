-- 1:1 chats read from the phone's WhatsApp history (FULL_HISTORY_SYNC_ON_DEMAND),
-- used ONLY by follow-ups: never shown on the Conversations page and never
-- part of the chat agent's reply memory. Each row holds the last messages of
-- one chat and that chat's latest follow-up decision.
CREATE TABLE "chat_follow_up_phone_chats" (
    "phone_number_id" TEXT NOT NULL REFERENCES "phone_numbers"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "peer_jid" TEXT NOT NULL,
    "alt_jid" TEXT,
    "peer_name" TEXT,
    "peer_phone" TEXT,
    "messages" JSONB NOT NULL DEFAULT '[]',
    "last_message_at" TIMESTAMPTZ NOT NULL,
    "last_customer_at" TIMESTAMPTZ,
    "imported_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "run_token" TEXT,
    "status" TEXT CHECK ("status" IN ('skipped', 'draft', 'sending', 'sent', 'failed')),
    "reason" TEXT,
    "message" TEXT,
    "checked_at" TIMESTAMPTZ,
    "attempted_customer_at" TIMESTAMPTZ,
    PRIMARY KEY ("phone_number_id", "peer_jid")
);

CREATE INDEX "chat_follow_up_phone_chats_run_idx" ON "chat_follow_up_phone_chats" ("phone_number_id", "run_token", "peer_jid");

ALTER TABLE "chat_follow_up_phone_chats" ENABLE ROW LEVEL SECURITY;
