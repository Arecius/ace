import type {
  ProcessOutcome,
  ProcessRequest,
  ProcessRunner,
} from '@/infrastructure/process/request.ts';

export function recordingRunner(respond: (request: ProcessRequest) => ProcessOutcome): {
  runner: ProcessRunner;
  requests: ProcessRequest[];
} {
  const requests: ProcessRequest[] = [];

  return {
    requests,
    runner: {
      run(request) {
        requests.push(request);

        return Promise.resolve(respond(request));
      },
    },
  };
}
