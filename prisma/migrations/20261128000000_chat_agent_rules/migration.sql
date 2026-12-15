-- Agent Rules: the owner's own rules for the agent, written in the Agent Rules
-- section of the dashboard and sent to the model right after their prompt.
-- '' = none, so every existing agent is unchanged.
--
-- Safe while the previous instance still serves (see src/migrate.ts): it never
-- reads or writes this column. IF NOT EXISTS so it can be added ahead of the
-- deploy.
ALTER TABLE "chat_agents"
  ADD COLUMN IF NOT EXISTS "agent_rules" TEXT NOT NULL DEFAULT '';
