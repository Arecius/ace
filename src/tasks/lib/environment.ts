type Environment = Record<string, string>;

// design.md §15.2: service Compose environment → task files in order → task inline environment →
// endpoint bindings for that service. `overrides` is the task-only layer: what the task adds on top
// of the service's own Compose environment.
export function resolveTaskEnvironment({
  service,
  files,
  inline,
  bindings,
}: {
  service: Environment;
  files: Environment[];
  inline: Environment;
  bindings: Environment;
}): { effective: Environment; overrides: Environment } {
  const overrides = Object.assign({}, ...files, inline, bindings) as Environment;

  return { effective: { ...service, ...overrides }, overrides };
}
