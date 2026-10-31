-- Idempotent: safe on an empty database and on one built earlier with `drizzle-kit push`.
CREATE TABLE IF NOT EXISTS "shipkit_customer" (
	"id" serial PRIMARY KEY NOT NULL,
	"email" varchar(255),
	"provider" varchar(50) NOT NULL,
	"provider_customer_id" varchar(255) NOT NULL,
	"product" text,
	"plan" text,
	"status" varchar(50),
	"first_paid_at" timestamp with time zone,
	"last_paid_at" timestamp with time zone,
	"source_app" varchar(255),
	"created_at" timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
	"updated_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "shipkit_user" ALTER COLUMN "email_verified" DROP DEFAULT;
--> statement-breakpoint
ALTER TABLE "shipkit_account" ADD COLUMN IF NOT EXISTS "id" varchar(255);
--> statement-breakpoint
ALTER TABLE "shipkit_account" ADD COLUMN IF NOT EXISTS "access_token_expires_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "shipkit_account" ADD COLUMN IF NOT EXISTS "refresh_token_expires_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "shipkit_account" ADD COLUMN IF NOT EXISTS "password" text;
--> statement-breakpoint
ALTER TABLE "shipkit_account" ADD COLUMN IF NOT EXISTS "created_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "shipkit_account" ADD COLUMN IF NOT EXISTS "updated_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "shipkit_session" ADD COLUMN IF NOT EXISTS "id" varchar(255);
--> statement-breakpoint
ALTER TABLE "shipkit_session" ADD COLUMN IF NOT EXISTS "ip_address" text;
--> statement-breakpoint
ALTER TABLE "shipkit_session" ADD COLUMN IF NOT EXISTS "user_agent" text;
--> statement-breakpoint
ALTER TABLE "shipkit_session" ADD COLUMN IF NOT EXISTS "created_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "shipkit_session" ADD COLUMN IF NOT EXISTS "updated_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "shipkit_temporary_link" ADD COLUMN IF NOT EXISTS "used_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "shipkit_user" ADD COLUMN IF NOT EXISTS "email_verified_flag" boolean DEFAULT false;
--> statement-breakpoint
ALTER TABLE "shipkit_verificationToken" ADD COLUMN IF NOT EXISTS "id" varchar(255);
--> statement-breakpoint
ALTER TABLE "shipkit_verificationToken" ADD COLUMN IF NOT EXISTS "created_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "shipkit_verificationToken" ADD COLUMN IF NOT EXISTS "updated_at" timestamp with time zone;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "customer_provider_customer_id_idx" ON "shipkit_customer" USING btree ("provider","provider_customer_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "customer_email_idx" ON "shipkit_customer" USING btree ("email");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "api_key_user_id_idx" ON "shipkit_api_key" USING btree ("user_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "api_key_project_id_idx" ON "shipkit_api_key" USING btree ("project_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "payment_user_id_idx" ON "shipkit_payment" USING btree ("user_id");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "payment_order_id_unique_idx" ON "shipkit_payment" USING btree ("order_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "project_member_project_id_idx" ON "shipkit_project_member" USING btree ("project_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "project_member_user_id_idx" ON "shipkit_project_member" USING btree ("user_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "project_team_id_idx" ON "shipkit_project" USING btree ("team_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "role_permission_permission_id_idx" ON "shipkit_role_permission" USING btree ("permission_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "session_user_id_idx" ON "shipkit_session" USING btree ("userId");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "team_member_user_id_idx" ON "shipkit_team_member" USING btree ("user_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "team_member_team_id_idx" ON "shipkit_team_member" USING btree ("team_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "temporary_link_user_id_idx" ON "shipkit_temporary_link" USING btree ("user_id");
--> statement-breakpoint
-- Backfill ids for rows written before Better Auth shared these tables.
UPDATE "shipkit_account" SET "id" = gen_random_uuid()::text WHERE "id" IS NULL;
--> statement-breakpoint
UPDATE "shipkit_session" SET "id" = gen_random_uuid()::text WHERE "id" IS NULL;
--> statement-breakpoint
UPDATE "shipkit_verificationToken" SET "id" = gen_random_uuid()::text WHERE "id" IS NULL;
