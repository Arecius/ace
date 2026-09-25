import { succeed, type Operation } from '@/core/operation.ts';
import { operation, type Trace } from '@/infrastructure/trace.ts';
import { loadProject } from '@/projects/load.ts';
import type { State } from '@/infrastructure/state.ts';

type RegisterInput = {
  manifestPath: string;
};

type RegisterOutput = {
  installationId: string;
  projectId: string;
  manifestPath: string;
};

type RegisterDependencies = {
  state: State;
  trace: Trace;
  signal?: AbortSignal;
};

export function createRegister({
  state,
  trace,
  signal,
}: RegisterDependencies): Operation<RegisterInput, RegisterOutput> {
  return operation('Projects.Register', trace, async ({ manifestPath }) => {
    const loaded = await loadProject(manifestPath);

    if (!loaded.success) {
      return loaded;
    }

    return state.update(
      trace.invocationId,
      (registry) => {
        const existing = Object.values(registry.installations).find(
          (installation) => installation.primaryManifest === loaded.data.manifestPath,
        );

        if (existing) {
          return succeed({
            installationId: existing.id,
            projectId: existing.projectId,
            manifestPath: existing.primaryManifest,
          });
        }

        const installationId = crypto.randomUUID();

        Object.assign(registry.installations, {
          [installationId]: {
            id: installationId,
            projectId: loaded.data.manifest.project.id,
            primaryManifest: loaded.data.manifestPath,
            primaryRoot: loaded.data.root,
            registeredAt: new Date().toISOString(),
          },
        });

        return succeed({
          installationId,
          projectId: loaded.data.manifest.project.id,
          manifestPath: loaded.data.manifestPath,
        });
      },
      signal,
    );
  });
}
