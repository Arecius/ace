import { connect } from "./database.ts"
import { notes } from "./schema.ts"
import { SENTINEL } from "./sentinel.ts"

const { client, db } = connect()

try {
  await db.insert(notes).values({ body: SENTINEL }).onConflictDoNothing()
  console.log(JSON.stringify({ event: "seeded", body: SENTINEL }))
} finally {
  await client.end()
}
