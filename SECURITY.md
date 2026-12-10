# Security

## Reporting a vulnerability

Do not open a public issue. Use GitHub's private reporting: on this repository, **Security** →
**Report a vulnerability**. The report stays private between you and the maintainers until a fix is
out.

Include what you can of:

- the version (`ace --version`) and your system,
- what an attacker needs (a file in the repository, a network position, a local account),
- the steps, and what they get.

Reports are answered on a best-effort basis. You will be told whether it is accepted, and credited
in the fix unless you ask not to be.

## Supported versions

Fixes go to the latest release and to `main`. Older releases are not patched.

## What is in scope

Ace runs Git, Docker and Compose on your machine with your account, and for some features opens
local sockets and a local proxy. In scope, for example:

- Ace touching containers, volumes, networks or files of another project or outside the project,
- something on the local network or another local user reaching what Ace opens,
- a crafted name, path or value making Ace run a command it should not,
- the installer or the installed skill writing outside the places `guide/what-ace-writes.md` lists.

## What is not a vulnerability

A project's `ace.yaml`, its Compose file and its task scripts are code. Running `ace up` or
`ace run` in a repository runs what that repository says, as running `docker compose up` or its
Makefile would. Read them before running a project you do not trust.
