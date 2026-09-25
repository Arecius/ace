import { z } from 'zod';

export const ResourceSchema = z.strictObject({
  kind: z.enum(['container', 'volume', 'network', 'image', 'worktree', 'file']),
  id: z.string(),
  ownership: z.enum(['workspace', 'external']),
  persistent: z.boolean(),
  createdByOperation: z.string().nullable(),
  state: z.enum(['planned', 'present', 'removed', 'unknown']),
});

export const WorkspaceSchema = z.strictObject({
  id: z.string().uuid(),
  installationId: z.string().uuid(),
  name: z.string(),
  root: z.string(),
  composeProject: z.string(),
  selectedServices: z.array(z.string()),
  profiles: z.array(z.string()),
  repositories: z.record(
    z.string(),
    z.strictObject({
      primaryPath: z.string(),
      workspacePath: z.string(),
      branch: z.string(),
      baseCommit: z.string(),
    }),
  ),
  definitionHash: z.string(),
  state: z.enum(['creating', 'ready', 'failed', 'removing']),
  resources: z.array(ResourceSchema),
  activeOperationId: z.string().nullable(),
  lastOperationId: z.string().nullable(),
});

export const InstallationSchema = z.strictObject({
  id: z.string().uuid(),
  projectId: z.string(),
  primaryManifest: z.string(),
  primaryRoot: z.string(),
  registeredAt: z.string(),
});

export const ReservationSchema = z.strictObject({
  daemonId: z.string(),
  host: z.literal('127.0.0.1'),
  port: z.number().int().min(1024).max(65535),
  protocol: z.enum(['tcp', 'udp']),
  workspaceId: z.string().uuid(),
  key: z.string(),
});

export const RegistrySchema = z.strictObject({
  schemaVersion: z.literal(1),
  revision: z.number().int().nonnegative(),
  installations: z.record(z.string(), InstallationSchema),
  workspaces: z.record(z.string(), WorkspaceSchema),
  reservations: z.array(ReservationSchema),
});

export type Registry = z.infer<typeof RegistrySchema>;

export type Workspace = z.infer<typeof WorkspaceSchema>;

export type Installation = z.infer<typeof InstallationSchema>;

export type Resource = z.infer<typeof ResourceSchema>;

export type Reservation = z.infer<typeof ReservationSchema>;
