ALTER TYPE "public"."external_api" ADD VALUE 'site';--> statement-breakpoint
ALTER TABLE "analysis" ADD COLUMN "extraction_cost_usd" numeric(10, 6);