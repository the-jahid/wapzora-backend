-- Take Order with photos: the photos a customer sends in a chat whose agent
-- takes orders are kept here, and attached (order_id) to that chat's order
-- when it is placed or changed, or when they arrive while it is still open.
-- The Orders page shows them. A photo no order took keeps order_id NULL.
--
-- A new table only: safe while the previous instance still serves (see
-- src/migrate.ts), which never reads or writes it.
CREATE TABLE IF NOT EXISTS "order_photos" (
    "id" TEXT NOT NULL DEFAULT (gen_random_uuid())::text,
    "user_id" TEXT NOT NULL REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "agent_id" TEXT,
    "phone_number_id" TEXT NOT NULL,
    "peer_jid" TEXT NOT NULL,
    "order_id" TEXT REFERENCES "orders"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "mime_type" TEXT NOT NULL,
    "size_bytes" INTEGER NOT NULL,
    "data" BYTEA NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "order_photos_chat_idx"
  ON "order_photos" ("user_id", "phone_number_id", "peer_jid", "created_at");
CREATE INDEX IF NOT EXISTS "order_photos_order_idx" ON "order_photos" ("order_id");

ALTER TABLE "order_photos" ENABLE ROW LEVEL SECURITY;
