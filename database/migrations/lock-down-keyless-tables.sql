-- ES-899: same steps as src/migrations/1796774400000-LockDownKeylessTables.ts, safe to run again.
DELETE FROM "system_configs" WHERE "key" IS NULL;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'system_configs'::regclass AND contype = 'p') THEN
    ALTER TABLE "system_configs" ADD CONSTRAINT "PK_system_configs_id" PRIMARY KEY ("id");
  END IF;
END $$;
CREATE SEQUENCE IF NOT EXISTS "user_activities_id_seq" OWNED BY "user_activities"."id";
SELECT setval('user_activities_id_seq', COALESCE((SELECT MAX("id") FROM "user_activities"), 0) + 1, false);
ALTER TABLE "user_activities" ALTER COLUMN "id" SET DEFAULT nextval('user_activities_id_seq');
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'user_activities'::regclass AND contype = 'p') THEN
    ALTER TABLE "user_activities" ADD CONSTRAINT "PK_user_activities_id" PRIMARY KEY ("id");
  END IF;
END $$;
DELETE FROM "user_preferences" a USING "user_preferences" b WHERE a."userId" = b."userId" AND a."id" < b."id";
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'user_preferences'::regclass AND conname = 'UQ_user_preferences_userId') THEN
    ALTER TABLE "user_preferences" ADD CONSTRAINT "UQ_user_preferences_userId" UNIQUE ("userId");
  END IF;
END $$;
