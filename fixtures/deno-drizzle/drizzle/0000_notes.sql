CREATE TABLE "notes" (
	"id" serial PRIMARY KEY NOT NULL,
	"body" text NOT NULL,
	CONSTRAINT "notes_body_unique" UNIQUE("body")
);
