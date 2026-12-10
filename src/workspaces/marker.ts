import { isAbsolute } from '@std/path';
import { z } from 'zod';
import { workspaceNamePattern } from '@/workspaces/workspaces.ts';

// The marker of a named workspace: it names the project and workspace itself, so nothing else is
// needed to interpret it.
export const WorkspaceMarkerSchema = z.strictObject({
  schemaVersion: z.literal(1),
  project: z.string().min(1),
  workspace: z
    .string()
    .regex(new RegExp(workspaceNamePattern))
    .refine((value) => value !== 'default'),
  primaryRoot: z.string().refine((value) => isAbsolute(value) && !value.includes('\0')),
});

export type WorkspaceMarker = z.infer<typeof WorkspaceMarkerSchema>;
