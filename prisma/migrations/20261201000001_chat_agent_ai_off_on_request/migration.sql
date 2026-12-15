-- Agent Rules > "Turn the AI off when asked": on, a customer who asks in the
-- chat for the AI to stop gets it switched off for that conversation only
-- (turn_off_ai), and the owner can type "AI off" / "AI on" to a customer from
-- the number's own phone. Off by default (the owner's request), so every
-- existing agent is unchanged.
--
-- Safe while the previous instance still serves (see src/migrate.ts): it never
-- reads or writes this column. IF NOT EXISTS so it can be added ahead of the
-- deploy.
ALTER TABLE "chat_agents"
  ADD COLUMN IF NOT EXISTS "ai_off_on_request" BOOLEAN NOT NULL DEFAULT false;
