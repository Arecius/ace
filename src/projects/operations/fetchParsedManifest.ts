import { parse } from '@std/yaml';
import { operation } from '@/core/operation.ts';
import { type Manifest, ManifestSchema } from '@/projects/schemas.ts';

type FetchParsedManifestInput = {
  // The text of an ace.yaml, such as the one `Projects.Init.Plan` drafts.
  text: string;
};

/**
 * Projects.FetchParsedManifest: reads the text of an ace.yaml and checks its schema.
 *
 * @returns The manifest, or null when the text is no YAML or not a valid ace.yaml.
 */
export const FetchParsedManifest = operation({
  name: 'Projects.FetchParsedManifest',
  process({ text }: FetchParsedManifestInput): Manifest | null {
    try {
      const parsed = ManifestSchema.safeParse(parse(text));

      return parsed.success ? parsed.data : null;
    } catch (error) {
      if (error instanceof SyntaxError) {
        return null;
      }

      throw error;
    }
  },
});
