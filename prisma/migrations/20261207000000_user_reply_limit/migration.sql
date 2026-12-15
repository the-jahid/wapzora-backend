-- AI replies an account bought, in all, in place of the free trial; null = as before.
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "reply_limit" INTEGER;
