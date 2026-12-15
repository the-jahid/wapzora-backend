-- Every limit is gone (2026-12-15): no cap on chat agents per account, no free
-- trial or bought reply allowance, and no hourly reply limit for agents or
-- groups. Nothing counts or caps AI replies any more.

-- Agents the free trial or a bought allowance switched off go back on first,
-- while trial_ended_at still says which ones: those still carrying the moment
-- the allowance ran out as their last change. An agent its owner has touched
-- since, or one without a number, stays as it is.
UPDATE "chat_agents" a SET "status" = 'active', "updated_at" = now()
FROM "users" u
WHERE a."user_id" = u."id"
  AND u."trial_ended_at" IS NOT NULL
  AND a."status" = 'inactive'
  AND a."phone_number_id" IS NOT NULL
  AND a."updated_at" BETWEEN u."trial_ended_at" - interval '1 second'
                         AND u."trial_ended_at" + interval '1 second';

ALTER TABLE "users"
  DROP COLUMN IF EXISTS "max_chat_agents",
  DROP COLUMN IF EXISTS "hourly_reply_limit",
  DROP COLUMN IF EXISTS "reply_limit",
  DROP COLUMN IF EXISTS "no_reply_limit_until",
  DROP COLUMN IF EXISTS "ai_reply_count",
  DROP COLUMN IF EXISTS "trial_ended_at";

ALTER TABLE "chat_agents"
  DROP COLUMN IF EXISTS "hourly_reply_count",
  DROP COLUMN IF EXISTS "hourly_window_started_at",
  DROP COLUMN IF EXISTS "group_hourly_reply_count",
  DROP COLUMN IF EXISTS "group_hourly_window_started_at";
