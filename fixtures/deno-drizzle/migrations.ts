import { migrate } from "drizzle-orm/postgres-js/migrator"
import type { connect } from "./database.ts"

export function applyMigrations({ db }: ReturnType<typeof connect>): Promise<void> {
  return migrate(db, { migrationsFolder: new URL("./drizzle", import.meta.url).pathname })
}
