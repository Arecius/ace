import { connect } from "./database.ts"
import { applyMigrations } from "./migrations.ts"

// Idempotent bootstrap: Drizzle records applied migrations and never drops data.
const connection = connect()

try {
  await applyMigrations(connection)
  console.log(JSON.stringify({ event: "migrated" }))
} finally {
  await connection.client.end()
}
