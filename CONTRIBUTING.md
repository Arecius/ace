# Contributing to Ace

Bug reports, ideas and pull requests are welcome.

## Found a bug?

Open an issue and say what you ran, what you expected and what happened. The output of
`ace doctor` usually helps, and so does running the command again with `--json`. Take out anything
private first.

If it is a security problem, please report it privately instead: see [SECURITY.md](SECURITY.md).

## Have an idea?

Open an issue and describe what you want to be able to do. For anything bigger than a small fix it
is worth talking before you write code, so nobody's work is wasted. Two things shape what fits:
Ace keeps no state of its own, and it drives Docker Compose instead of replacing it.

## Sending a change

The README's [Contributing](README.md#contributing) section has the commands and a map of the
folders; [AGENTS.md](AGENTS.md) explains how the code is organized. Before you open a pull request,
these should pass:

```sh
deno task check && deno task lint && npm run format:check && deno task test
```

The tests need no Docker daemon, so they run anywhere. A change is easiest to review when it does
one thing and brings its tests. If it changes a command or its output, the docs in `guide/` and
`skills/ace/` change with it.

## License

Contributions are licensed under the [Apache License 2.0](LICENSE), like the rest of Ace.
