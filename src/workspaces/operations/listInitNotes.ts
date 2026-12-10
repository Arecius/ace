import { operation, reject } from '@/core/operation.ts';
import type { Notice } from '@/core/notice.ts';
import { systemErrorId } from '@/core/systemError.ts';
import { FetchRepositoryPlace } from '@/git/operations/fetchRepositoryPlace.ts';
import { FetchParsedManifest } from '@/projects/operations/fetchParsedManifest.ts';
import { ownWorkspacesRoot } from '@/workspaces/lib/ownWorkspacesRoot.ts';
import { gitConfigBase } from '@/workspaces/queries/gitConfigBase.ts';
import { otherCheckouts } from '@/workspaces/queries/otherCheckouts.ts';

type ListInitNotesInput = {
  // The ace.yaml `Projects.Init.Plan` drafted, as its text.
  manifest: string;
  // The folder it goes in.
  projectRoot: string;
};

/**
 * Workspaces.ListInitNotes: what `ace init` says about the workspaces of the ace.yaml it drafts:
 * where they go when the project is below the top of its repository, and that their folder already
 * holds the workspaces of another checkout, which `ace up -w` would refuse to share.
 *
 * @returns The notes, in that order; none for a text that is no valid ace.yaml.
 * @error `permission_required`: a file on the way cannot be read due to its permissions.
 * @error `setup_file_failed`: the system refused to read a file in any other way.
 */
export const ListInitNotes = operation({
  name: 'Workspaces.ListInitNotes',
  validate,
  process,
});

async function validate({ manifest: text, projectRoot }: ListInitNotesInput) {
  const manifest = await FetchParsedManifest.execute({ text });

  if (!manifest) {
    return null;
  }

  try {
    const others = await otherCheckouts({ manifest, projectRoot });
    const place = await FetchRepositoryPlace.execute({ folder: projectRoot });

    // Only a shared folder needs a suggestion of another.
    const suggested = others.shared
      ? ownWorkspacesRoot(await gitConfigBase(manifest, projectRoot), others.root)
      : null;

    return { others, place, suggested };
  } catch (error) {
    return reject(systemErrorId(error, 'setup_file_failed'));
  }
}

function process(_input: ListInitNotesInput, read: Awaited<ReturnType<typeof validate>>): Notice[] {
  if (!read) {
    return [];
  }

  const { others, place, suggested } = read;
  const notes: Notice[] = [];
  const notice = (note: Notice) => notes.push(note);

  if (place?.projectPath) {
    notice({
      id: 'init_project_below_top',
      projectPath: place.projectPath,
      top: place.top,
      folder: others.root,
    });
  }

  if (others.shared) {
    notice({
      id: 'init_workspaces_folder_shared',
      checkout: others.checkouts.join(', '),
      folder: others.root,
      suggested,
    });
  }

  return notes;
}
