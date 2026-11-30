import type { Inspection } from '@/infrastructure/docker.ts';

export function identity(object: Inspection): string {
  return (object.Name ?? object.Id ?? '').replace(/^\//, '');
}

export function imageNames(object: Inspection): string[] {
  return object.RepoTags?.length ? object.RepoTags : [object.Id ?? ''];
}
