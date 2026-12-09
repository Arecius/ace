// What other domains take from Docker besides its operations: the handles they build once and pass
// on, and the types and the Compose schema as the contract.
export {
  createDocker,
  createDockerInspection,
  type Docker,
  type DockerInspection,
  type Inspection,
} from '@/docker/lib/client.ts';

export {
  type Compose,
  type ComposeInvocation,
  type ComposeTarget,
  createCompose,
} from '@/docker/lib/compose.ts';

export { type ComposeModel, ComposeSchema } from '@/docker/lib/composeModel.ts';
