<!-- Part of the ace skill: ace skill install replaces this file, and removes it once the skill no longer has it. -->

## Sharing on the internet

`ace share` gives a running endpoint a public `https://` URL. Read it from `--json`
(`result.data.shares[].url`) or from `ace status --json` (`shares[]`, `url: null` while a tunnel is
not up); never guess it, and expect a new one after each start with Cloudflare.

- It publishes the service to anyone with the URL, so it asks `[y/N]` first. An agent has no
  terminal: without `--yes` it gets `share_confirmation_required` (exit 2). Pass `--yes` only when
  the user asked for the share, and stop it (`ace share --stop`) when the need is over. A share
  that runs already is returned without a question.
- `--auth` protects a share with HTTP basic authentication, with any provider. The credentials are
  in `shares[].auth` (`user`, `password`) of the run that made the share and nowhere after it
  (`password: null` on a share that ran already); `ACE_SHARE_AUTH=user:password` sets them, and
  text that is not that is `share_auth_invalid`. Give the user the password with the URL. Leave
  `--auth` off a share that receives webhooks: they cannot log in.
- For an address that stays the same: `--hostname <host>` (one endpoint), or `ACE_SHARE_DOMAIN`
  in the environment for `<stack>-<endpoint>.<domain>` on every Cloudflare share. Cloudflare needs
  `cloudflared` installed (`share_cloudflared_missing`) and logged in
  (`share_cloudflare_login_missing`); `share_tunnel_failed` carries what cloudflared said, for
  example a DNS record that already points elsewhere. The tunnel and its DNS record stay on the
  account after the share stops. With ngrok, `--hostname` is a domain reserved in the account.
- A new quick tunnel is handed back once Cloudflare serves it (up to a minute; Ace requests the
  URL without asking DNS for the new name). `answers: false` on a share means it did not answer
  in that time, so wait before requesting it; `null` means it was not checked.
- The service must be running (`share_service_not_running`); ngrok with no token in
  `NGROK_AUTHTOKEN` or in an installed ngrok's configuration is `share_token_missing`; `share_start_failed` carries what the tunnel client said;
  `share_url_timeout` means no URL came in 30 seconds.
- A development server that answers "blocked host" or "invalid host header" through the tunnel
  needs `ace share --rewrite-host`, which sends it its local hostname. Without the flag the service
  sees the public hostname, which absolute URLs and redirects need.
- The stack's variables do not change: `ACE_URL_<KEY>` stays the local URL, so two endpoints that
  call each other through those URLs still do it locally.
