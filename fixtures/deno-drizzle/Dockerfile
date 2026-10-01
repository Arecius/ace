FROM denoland/deno:2.4.5@sha256:d0f3854232ab56efe1ed8af32a6042fce67f75027c4f473e7543ae15a19d0fd6
ENTRYPOINT []
WORKDIR /app
COPY . .
RUN deno install --frozen --entrypoint server.ts migrate.ts seed.ts reset.ts notes_test.ts
