// Where the tests may write, and the folder holding only the deno executable for tests that
// build their own PATH. scripts/test.sh (`deno task test`) creates both under the system temp
// folder, resolved through links (macOS /tmp is /private/tmp) so they compare equal to real
// paths, and grants Deno write access to the test root alone.
function required(name: string): string {
  const value = Deno.env.get(name);

  if (!value) {
    throw new Error(`${name} is not set; run the tests with deno task test`);
  }

  return value;
}

export const testRoot = required('ACE_TEST_ROOT');

export const denoBinDir = required('DENO_TEST_BIN_DIR');
