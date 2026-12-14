CREATE TABLE "agents" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"agent_email" text NOT NULL,
	"display_name" text,
	"telegram_chat_id" text,
	"telegram_user_id" text,
	"brands" jsonb,
	"is_admin" boolean DEFAULT false NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"source" text DEFAULT 'gb' NOT NULL,
	"last_synced_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agents_agent_email_unique" UNIQUE("agent_email"),
	CONSTRAINT "agents_telegram_chat_id_unique" UNIQUE("telegram_chat_id")
);
