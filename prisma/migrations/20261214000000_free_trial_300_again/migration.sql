-- The free trial goes from 200 back to 300 AI replies (FREE_TRIAL_REPLIES).
-- Free accounts stopped under 300 are reopened, and the agents the limit itself
-- had switched off go back on: those still carrying the moment the trial ended
-- as their last change. An agent its owner has touched since, or one without a
-- number, stays off. Paid plans and bought replies aren't touched, and nothing
-- is deleted.
--
-- Idempotent. Run it again after the deploy: the previous instance (still at
-- 200) stops a reopened account again at its next message.
WITH stopped AS (
  SELECT u."id", u."trial_ended_at" FROM "users" u
  WHERE u."trial_ended_at" IS NOT NULL
    AND u."ai_reply_count" < 300
    AND u."reply_limit" IS NULL
    AND (u."no_reply_limit_until" IS NULL OR u."no_reply_limit_until" <= now())
  FOR UPDATE
), reopened AS (
  UPDATE "users" u SET "trial_ended_at" = NULL
  FROM stopped s
  WHERE u."id" = s."id"
)
UPDATE "chat_agents" a SET "status" = 'active', "updated_at" = now()
FROM stopped s
WHERE a."user_id" = s."id"
  AND a."status" = 'inactive'
  AND a."phone_number_id" IS NOT NULL
  AND a."updated_at" BETWEEN s."trial_ended_at" - interval '1 second'
                         AND s."trial_ended_at" + interval '1 second';
