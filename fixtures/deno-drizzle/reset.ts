import { connect } from "./database.ts"
import { applyMigrations } from "./migrations.ts"

// Test-only reset: refuses any database other than app_test, then re-migrates it.
const connection = connect()

try {
  const [{ name }] = await connection.client`select current_database() as name`

  if (name !== "app_test") {
    throw new Error(`refusing to reset ${name}`)
  }

  await connection.client.unsafe(
    "drop schema if exists drizzle cascade; drop schema public cascade; create schema public",
  )
  await applyMigrations(connection)
  console.log(JSON.stringify({ event: "test_database_reset", database: name }))
} finally {
  await connection.client.end()
}
