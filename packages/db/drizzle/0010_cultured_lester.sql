CREATE TYPE "public"."external_api" AS ENUM('openai', 'gemini', 'dataforseo');--> statement-breakpoint
ALTER TYPE "public"."run_cancel_reason" ADD VALUE 'cost_unknown';--> statement-breakpoint
CREATE TABLE "external_api_call" (
	"id" uuid PRIMARY KEY NOT NULL,
	"api" "external_api" NOT NULL,
	"organization_id" uuid NOT NULL,
	"called_at" timestamp with time zone DEFAULT now() NOT NULL,
	"succeeded" boolean NOT NULL,
	"http_status" smallint,
	"error_code" text,
	"error" text
);
--> statement-breakpoint
ALTER TABLE "run" ADD COLUMN "live_budget_checked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "serp_result" ADD COLUMN "extraction_cost_usd" numeric(10, 6);--> statement-breakpoint
ALTER TABLE "external_api_call" ADD CONSTRAINT "external_api_call_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "external_api_call_called_at_idx" ON "external_api_call" USING btree ("called_at");--> statement-breakpoint
CREATE INDEX "external_api_call_api_called_at_idx" ON "external_api_call" USING btree ("api","called_at");