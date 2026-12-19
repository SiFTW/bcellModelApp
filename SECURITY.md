# Security and deployment scope

This tool is a **trusted research application**, not a multi-tenant public web
service. It executes uploaded scientific code and has no built-in user-account
system.

## Important trust boundary

- Importing a Jupyter/Julia notebook sheet or defining a custom model can run
  user-supplied Julia code to evaluate input curves, and custom model callbacks
  are Julia code executed by the simulation engine. Treat these uploads like
  running a script on the server.
- The HTTP API has no user authentication. Deploy it only on a private network
  (for example a host firewall or a WireGuard/Tailscale tailnet) or behind an
  authenticated TLS reverse proxy. Do not expose it directly to the public
  internet.
- The server binds `127.0.0.1` by default (`BCELLAPP_HOST`). The included live
  systemd unit sets `BCELLAPP_HOST=0.0.0.0` explicitly for the firewalled
  workstation tailnet deployment.
- Admin deletion endpoints (`DELETE /api/results/<slug>`,
  `DELETE /api/cohort/datasets/<id>`, and `/api/admin/verify`) are disabled
  unless `BCELLAPP_ADMIN_PASSWORD` is set to a non-empty secret. Configure it in
  an untracked `~/.config/bcell-model-app.env` for systemd deployments. Use a
  strong random value and do not commit environment files.
- OncoKB API keys are supplied by the user per request. They are not written to
  the repository or logs/exports. Use HTTPS for `ONCOKB_API_BASE` (the default
  is HTTPS) and avoid running the service over an untrusted plain-HTTP network.
  Redirects to a different origin are blocked so the `Authorization` header is
  not forwarded to another host.
- Result and model identifiers are restricted to safe slug/model-id patterns,
  file-serving routes resolve and check destination containment, and JSON
  uploads reject non-finite numbers and negative Content-Length values.

## Protection of runtime data

- `data/results/`, `data/jobs/`, `data/models/`, `data/cohort/datasets/`,
  `logs/`, and `data/tmp/` are git-ignored runtime state. Do not commit or
  publish them or local `.env` / key files.
- Back up any custom models or imported results you need to keep; the live
  deployment restarts the server after verified updates, and admin deletion is
  permanent.

## Reporting a vulnerability

Please report security issues privately using GitHub's **Security → Report a
vulnerability** advisory form on the repository, or contact the maintainer
listed on the GitHub profile rather than opening a public issue with exploit
details. Include the affected revision, route/feature and a minimal reproduction.
