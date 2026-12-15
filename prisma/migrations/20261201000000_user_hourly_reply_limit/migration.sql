-- Per-account hourly AI reply limit for each agent; null = HOURLY_REPLY_LIMIT.
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "hourly_reply_limit" INTEGER;
