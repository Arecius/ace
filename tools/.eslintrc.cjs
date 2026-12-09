// ESLint runs from the repository root (see package.json here), so paths in rules are from there.
// What this folder holds is named by full path, because the files it checks are outside it.
const { join } = require('node:path');

// Each folder of src imports only from the folders listed before it.
const layers = [
  'core',
  'infrastructure',
  'git',
  'docker',
  'skills',
  'projects',
  'slots',
  'runs',
  'volumes',
  'stacks',
  'tasks',
  'deploys',
  'workspaces',
  'diagnostics',
  'cli',
];

// Today's imports against that order: `<folder> > <folder it imports>` and the files it takes.
// Nothing is added here; each move of the plan deletes the lines it makes unnecessary.
const wrongWay = {};

const layerZones = layers.flatMap((target, index) =>
  layers.slice(index + 1).map((from) => ({
    target: `./src/${target}`,
    from: `./src/${from}`,
    except: (wrongWay[`${target} > ${from}`] ?? []).map((file) => `./${file}`),
    message: `src/${target} is below src/${from} in the layer order (tools/.eslintrc.cjs).`,
  })),
);

module.exports = {
  root: true,
  extends: ['airbnb-base', 'plugin:@typescript-eslint/recommended', 'plugin:prettier/recommended'],
  parser: '@typescript-eslint/parser',
  parserOptions: { ecmaVersion: 'latest', sourceType: 'module' },
  env: { es2022: true },
  globals: {
    Deno: 'readonly',
    crypto: 'readonly',
    AbortController: 'readonly',
    AbortSignal: 'readonly',
    TextEncoder: 'readonly',
    TextDecoder: 'readonly',
    ReadableStream: 'readonly',
    URL: 'readonly',
    setTimeout: 'readonly',
    clearTimeout: 'readonly',
  },
  settings: {
    'import/resolver': {
      [require.resolve('eslint-import-resolver-typescript')]: {
        project: join(__dirname, 'tsconfig.eslint.json'),
      },
    },
    'import/core-modules': ['@std/assert', '@std/path', '@std/yaml', '@std/cli/parse-args', 'zod'],
  },
  rules: {
    // Deno uses explicit TypeScript imports; shared conventions require named exports.
    'import/extensions': ['error', 'ignorePackages', { ts: 'always' }],
    'import/prefer-default-export': 'off',
    'import/no-restricted-paths': ['error', { zones: layerZones }],
    'import/no-extraneous-dependencies': 'off',
    // TypeScript checks bindings and declarations, including erased types.
    'no-undef': 'off',
    'no-unused-vars': 'off',
    'no-use-before-define': 'off',
    '@typescript-eslint/no-use-before-define': ['error', { functions: false, typedefs: false }],
    // Ordered resource operations and stream iteration require native loops and await.
    'no-await-in-loop': 'off',
    'no-restricted-syntax': ['error', 'ForInStatement', 'LabeledStatement', 'WithStatement'],
    curly: ['error', 'all'],
    'max-statements-per-line': ['error', { max: 1 }],
    'padding-line-between-statements': [
      'error',
      { blankLine: 'always', prev: '*', next: ['function', 'class', 'export'] },
      { blankLine: 'always', prev: ['function', 'class', 'block-like'], next: '*' },
      { blankLine: 'always', prev: '*', next: ['if', 'for', 'while', 'switch', 'try', 'return'] },
      { blankLine: 'always', prev: 'multiline-const', next: '*' },
      { blankLine: 'always', prev: '*', next: 'multiline-const' },
      { blankLine: 'always', prev: 'multiline-expression', next: '*' },
    ],
  },
};
