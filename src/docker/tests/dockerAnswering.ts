import { createDocker, createDockerInspection } from '@/docker/lib/client.ts';
import type { ProcessOutcome, ProcessRequest } from '@/infrastructure/process/request.ts';
import { recordingRunner } from './recordingRunner.ts';

export function dockerAnswering(respond: (request: ProcessRequest) => ProcessOutcome) {
  const { runner, requests } = recordingRunner(respond);
  const { signal } = new AbortController();
  const docker = createDocker({ runner, signal });
  const inspection = createDockerInspection({ docker, signal });

  return { docker, inspection, requests };
}
