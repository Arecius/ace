import { drizzle } from "drizzle-orm/postgres-js"
import postgres from "postgres"
import * as schema from "./schema.ts"

export function connect() {
  const url = Deno.env.get("DATABASE_URL")

  if (!url) {
    throw new Error("DATABASE_URL is required")
  }

  const client = postgres(url, { max: 1, onnotice: () => {} })

  return { client, db: drizzle(client, { schema }) }
}
