import { message } from "./message.ts"

console.log(JSON.stringify({ event: "worker_started", value: message() }))
setInterval(() => {}, 60_000)
