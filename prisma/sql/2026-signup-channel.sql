-- Signup channel (statistics for the daily/weekly super-admin report)
-- Additive and idempotent. Apply on every environment after db:push.
-- Existing accounts keep NULL (reported as "unknown channel").
BEGIN;
ALTER TABLE "AccountUser" ADD COLUMN IF NOT EXISTS "signupChannel" VARCHAR(8);
COMMIT;
