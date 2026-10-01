import { eq } from "drizzle-orm"
import { connect } from "./database.ts"
import { notes } from "./schema.ts"
import { SENTINEL } from "./sentinel.ts"

Deno.test("notes round-trip in the test database only", async () => {
  const { client, db } = connect()

  try {
    const [{ name }] = await client`select current_database() as name`
    const [inserted] = await db.insert(notes).values({ body: "ace-test-note" }).returning()
    const sentinel = await db.select().from(notes).where(eq(notes.body, SENTINEL))

    if (name !== "app_test" || inserted?.body !== "ace-test-note" || sentinel.length !== 0) {
      throw new Error("test task did not run against an isolated test database")
    }

    await db.delete(notes).where(eq(notes.id, inserted.id))
  } finally {
    await client.end()
  }
})
