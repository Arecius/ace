import { connect } from "./database.ts"
import { notes } from "./schema.ts"

const { db } = connect()

Deno.serve({ hostname: "0.0.0.0", port: 8080 }, async () => {
  return Response.json(await db.select().from(notes))
})
