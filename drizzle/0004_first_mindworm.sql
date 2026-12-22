ALTER TABLE "conversations" ADD COLUMN "owner_email" text;--> statement-breakpoint
ALTER TABLE "conversations" ADD COLUMN "owner_name" text;--> statement-breakpoint
ALTER TABLE "conversations" ADD COLUMN "assignment_state" text;--> statement-breakpoint
ALTER TABLE "conversations" ADD COLUMN "routing_to" text;--> statement-breakpoint
ALTER TABLE "conversations" ADD COLUMN "routing_recipients" jsonb;