import { message } from "./message.ts"

Deno.test("message returns the fixture value", () => {
  if (message() !== "ace-fixture-v1") {
    throw new Error("unexpected fixture message")
  }
})
