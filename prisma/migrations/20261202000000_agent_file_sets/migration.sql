-- Images & Files > Multiple: several images uploaded together under ONE note,
-- which the agent sends together. Every image of a set shares a group_id; a
-- single file keeps NULL, so every existing file is unchanged.
--
-- Safe while the previous instance still serves (see src/migrate.ts): it never
-- reads or writes this column. IF NOT EXISTS so it can be added ahead of the
-- deploy (AgentFilesService also adds it on first use when it is missing).
ALTER TABLE "agent_files" ADD COLUMN IF NOT EXISTS "group_id" TEXT;
