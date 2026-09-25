import { message } from "./message.ts"

Deno.serve({ hostname: "0.0.0.0", port: 8080 }, () => {
  return new Response(message())
})
