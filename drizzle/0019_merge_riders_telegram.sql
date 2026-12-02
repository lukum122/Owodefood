-- ONE RIDER PROFILE PER ACCOUNT -------------------------------------------
-- Some accounts ended up with two or more rider profiles, splitting their
-- jobs, deliveries and earnings. Keep one per account (approved first, then
-- the one with the most orders, then the oldest) and move everything that
-- pointed at the others onto it. The map is kept as a record of the merge.
CREATE TABLE IF NOT EXISTS "rider_merge_log" (
	"old_id" text PRIMARY KEY NOT NULL,
	"keep_id" text NOT NULL,
	"user_id" text NOT NULL,
	"merged_at" text NOT NULL
);--> statement-breakpoint
INSERT INTO "rider_merge_log" ("old_id", "keep_id", "user_id", "merged_at")
SELECT r."id", k."id", r."user_id", to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
FROM (
	SELECT rr."id", rr."user_id",
		ROW_NUMBER() OVER (
			PARTITION BY rr."user_id"
			ORDER BY (rr."status" = 'approved') DESC,
				(SELECT count(*) FROM "orders" o WHERE o."rider_id" = rr."id") DESC,
				rr."created_at" ASC, rr."id" ASC
		) AS rn
	FROM "riders" rr WHERE rr."user_id" IS NOT NULL
) r
JOIN (
	SELECT x."id", x."user_id" FROM (
		SELECT rr."id", rr."user_id",
			ROW_NUMBER() OVER (
				PARTITION BY rr."user_id"
				ORDER BY (rr."status" = 'approved') DESC,
					(SELECT count(*) FROM "orders" o WHERE o."rider_id" = rr."id") DESC,
					rr."created_at" ASC, rr."id" ASC
			) AS rn
		FROM "riders" rr WHERE rr."user_id" IS NOT NULL
	) x WHERE x.rn = 1
) k ON k."user_id" = r."user_id"
WHERE r.rn > 1
ON CONFLICT ("old_id") DO NOTHING;--> statement-breakpoint
UPDATE "orders" SET "rider_id" = m."keep_id"
FROM "rider_merge_log" m WHERE "orders"."rider_id" = m."old_id";--> statement-breakpoint
UPDATE "payout_logs" SET "recipient_id" = m."keep_id"
FROM "rider_merge_log" m WHERE "payout_logs"."recipient_type" = 'rider' AND "payout_logs"."recipient_id" = m."old_id";--> statement-breakpoint
UPDATE "payout_requests" SET "recipient_id" = m."keep_id"
FROM "rider_merge_log" m WHERE "payout_requests"."recipient_type" = 'rider' AND "payout_requests"."recipient_id" = m."old_id";--> statement-breakpoint
-- Bank details: the kept profile's own details win; otherwise the most
-- recently saved details from the merged profiles move across.
DELETE FROM "payout_accounts" pa USING "rider_merge_log" m
WHERE pa."recipient_type" = 'rider' AND pa."recipient_id" = m."old_id"
	AND EXISTS (SELECT 1 FROM "payout_accounts" k WHERE k."recipient_type" = 'rider' AND k."recipient_id" = m."keep_id");--> statement-breakpoint
DELETE FROM "payout_accounts" pa USING (
	SELECT a."id", ROW_NUMBER() OVER (PARTITION BY m."keep_id" ORDER BY a."updated_at" DESC) AS rn
	FROM "payout_accounts" a JOIN "rider_merge_log" m ON a."recipient_type" = 'rider' AND a."recipient_id" = m."old_id"
) d WHERE pa."id" = d."id" AND d.rn > 1;--> statement-breakpoint
UPDATE "payout_accounts" SET "recipient_id" = m."keep_id"
FROM "rider_merge_log" m WHERE "payout_accounts"."recipient_type" = 'rider' AND "payout_accounts"."recipient_id" = m."old_id";--> statement-breakpoint
-- If any merged profile was approved, the kept one is too.
UPDATE "riders" SET "status" = 'approved'
WHERE "id" IN (SELECT m."keep_id" FROM "rider_merge_log" m JOIN "riders" o ON o."id" = m."old_id" WHERE o."status" = 'approved');--> statement-breakpoint
DELETE FROM "riders" WHERE "id" IN (SELECT "old_id" FROM "rider_merge_log");--> statement-breakpoint
-- From now on the database itself refuses a second profile.
CREATE UNIQUE INDEX IF NOT EXISTS "riders_user_id_unique" ON "riders" ("user_id");
--> statement-breakpoint
-- RIDERS' TELEGRAM BOT ----------------------------------------------------
CREATE TABLE IF NOT EXISTS "rider_telegram_links" (
	"telegram_user_id" text PRIMARY KEY NOT NULL,
	"rider_id" text NOT NULL,
	"user_id" text NOT NULL,
	"telegram_name" text,
	"linked_at" text NOT NULL
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "rider_telegram_links_rider_uq" ON "rider_telegram_links" ("rider_id");--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "rider_telegram_codes" (
	"code" text PRIMARY KEY NOT NULL,
	"rider_id" text NOT NULL,
	"user_id" text NOT NULL,
	"expires_at" text NOT NULL
);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "telegram_job_posts" (
	"order_id" text PRIMARY KEY NOT NULL,
	"chat_id" text NOT NULL,
	"message_id" integer NOT NULL,
	"posted_at" text NOT NULL,
	"closed_at" text,
	"closed_note" text
);--> statement-breakpoint
ALTER TABLE "rider_merge_log" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "rider_telegram_links" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "rider_telegram_codes" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "telegram_job_posts" ENABLE ROW LEVEL SECURITY;
