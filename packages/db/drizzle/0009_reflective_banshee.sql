ALTER TYPE "public"."run_cancel_reason" ADD VALUE 'budget_exceeded';--> statement-breakpoint
CREATE TABLE "organization_setting" (
	"organization_id" uuid PRIMARY KEY NOT NULL,
	"llm_live" boolean DEFAULT false NOT NULL,
	"serp_live" boolean DEFAULT false NOT NULL,
	"site_live" boolean DEFAULT false NOT NULL,
	"monthly_budget_usd" numeric(10, 2),
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "organization_setting_budget_non_negative" CHECK ("organization_setting"."monthly_budget_usd" is null or "organization_setting"."monthly_budget_usd" >= 0)
);
--> statement-breakpoint
CREATE TABLE "organization_setting_change" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" uuid NOT NULL,
	"actor_user_id" uuid,
	"actor_email" text NOT NULL,
	"field" text NOT NULL,
	"before" jsonb,
	"after" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "organization_setting" ADD CONSTRAINT "organization_setting_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "organization_setting_change" ADD CONSTRAINT "organization_setting_change_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "organization_setting_change" ADD CONSTRAINT "organization_setting_change_actor_user_id_user_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "organization_setting_change_organization_id_created_at_idx" ON "organization_setting_change" USING btree ("organization_id","created_at");--> statement-breakpoint
CREATE INDEX "organization_setting_change_created_at_idx" ON "organization_setting_change" USING btree ("created_at");