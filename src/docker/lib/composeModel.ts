import { z } from 'zod';

// The part of a rendered Compose file (`docker compose config`) that Ace reads.
const volume = z
  .object({
    type: z.string(),
    source: z.string().optional(),
    target: z.string(),
    read_only: z.boolean().optional(),
  })
  .passthrough();

const resource = z
  .object({
    name: z.string().optional(),
    external: z.boolean().optional(),
    internal: z.boolean().optional(),
    labels: z.record(z.string(), z.string()).optional(),
  })
  .passthrough();

export const ComposeSchema = z
  .object({
    services: z.record(
      z.string(),
      z
        .object({
          image: z.string().optional(),
          build: z
            .union([
              z.string(),
              z
                .object({
                  context: z.string().optional(),
                  labels: z.record(z.string(), z.string()).optional(),
                })
                .passthrough(),
            ])
            .optional(),
          depends_on: z.union([z.array(z.string()), z.record(z.string(), z.unknown())]).optional(),
          volumes: z.array(volume).optional(),
          ports: z
            .array(
              z
                .object({
                  target: z.number(),
                  published: z.union([z.string(), z.number()]).optional(),
                  host_ip: z.string().optional(),
                  protocol: z.string().optional(),
                })
                .passthrough(),
            )
            .optional(),
          labels: z.record(z.string(), z.string()).optional(),
          networks: z.record(z.string(), z.unknown()).optional(),
          environment: z
            .record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()]))
            .optional(),
          healthcheck: z.object({ disable: z.boolean().optional() }).passthrough().optional(),
          profiles: z.array(z.string()).optional(),
          container_name: z.string().optional(),
          network_mode: z.string().optional(),
          pid: z.string().optional(),
          ipc: z.string().optional(),
          volumes_from: z.unknown().optional(),
          tty: z.boolean().optional(),
          stdin_open: z.boolean().optional(),
        })
        .passthrough(),
    ),
    volumes: z.record(z.string(), resource).default({}),
    networks: z.record(z.string(), resource).default({}),
  })
  .passthrough();

export type ComposeModel = z.infer<typeof ComposeSchema>;
