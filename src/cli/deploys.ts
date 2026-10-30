import type { OperationResult } from '@/core/operation.ts';
import { createDeploy } from '@/deploys/operations/deploy.ts';
import { createList } from '@/deploys/operations/list.ts';
import { createPlan } from '@/deploys/operations/plan.ts';
import { createGit } from '@/infrastructure/git.ts';
import type { ProcessRunner } from '@/infrastructure/process.ts';
import type { Trace } from '@/infrastructure/trace.ts';
import type { ResolveOutput } from '@/workspaces/operations/resolve.ts';

type DeployCommand = {
  context: ResolveOutput;
  trace: Trace;
  runner: ProcessRunner;
  signal: AbortSignal;
};

type DeployTarget = DeployCommand & { environment: string; ref: string; forwarded: string[] };

export function runDeploy({
  context,
  trace,
  runner,
  signal,
  environment,
  ref,
  forwarded,
}: DeployTarget): Promise<OperationResult<unknown>> {
  const git = createGit({ runner, signal });
  // Cleanup must still run after the caller's signal aborts the deploy.
  const cleanupGit = createGit({ runner, signal: new AbortController().signal });

  return createDeploy({ git, cleanupGit, runner, signal, trace }).execute({
    context,
    environment,
    ref,
    forwarded,
  });
}

export function planDeploy({
  context,
  trace,
  runner,
  signal,
  environment,
  ref,
  forwarded,
}: DeployTarget): Promise<OperationResult<unknown>> {
  return createPlan({ git: createGit({ runner, signal }), trace }).execute({
    context,
    environment,
    ref,
    forwarded,
  });
}

export function listDeploys({
  context,
  trace,
  environment,
}: DeployCommand & { environment?: string }): Promise<OperationResult<unknown>> {
  return createList({ trace }).execute({ projectId: context.manifest.project.id, environment });
}
