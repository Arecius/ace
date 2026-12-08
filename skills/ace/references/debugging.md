<!-- Part of the ace skill: ace skill install replaces this file, and removes it once the skill no longer has it. -->

## Debugging a service

`debug:` in `ace.yaml` says how each service is debugged, by service name:

```yaml
debug:
  web: { terminal: true } # byebug / pry / pdb: its Compose service has stdin_open and tty
  api: { port: inspector, variant: debug } # a key of ports (TCP); the variant that starts its debug mode
```

- `ace debug --json` gives `result.data.debuggers[]`: `service`, `running`, `terminal`, `address`
  (`host`, `port`, or null), `listening` (whether something answers there, null when not tried),
  `variant` and `variantActive`. Read the address from it; never guess the port.
- `ace debug <service>` attaches to the service's terminal only when a person runs it on a
  terminal. An agent has none: it gets the same data and nothing is attached. Set the breakpoint,
  then ask the user to run `ace debug <service>` in their terminal and trigger the code.
- Refusals: `debug_service_unknown` (not under `debug:`), `debug_variant_inactive` (run
  `ace up --variant <variant>`), `debug_service_not_running`, `debug_terminal_undeclared`,
  `debug_terminal_missing` (the Compose service lacks `stdin_open: true` and `tty: true`),
  `debug_index_unknown`, and `debug_invalid` for an entry of ace.yaml with neither a terminal nor
  a declared TCP port, or an undeclared variant.
- Leaving with Ctrl-P Ctrl-Q keeps the service running; Ctrl-C goes to the service. Ace adds
  nothing to the Compose file: the terminal settings, the debug command and the published port
  are the project's.
