# mail-calendar-mcp

Cloudflare Worker (`icloud-mail.syhuang.workers.dev`) serving iCloud IMAP/SMTP, Gmail, Google Calendar, and iCloud Contacts behind `mail_*` / `calendar_*` / `contacts_*` tools ([README.md](README.md), [docs/WORKER.md](docs/WORKER.md)). Agents reach it through `comms` over the `AgentMcp` service binding.

- Package manager: **`pnpm` only** (`preinstall` refuses npm/yarn).
- Checks before landing: `pnpm typecheck`, `pnpm lint`, `pnpm test`, `pnpm test:worker` (and `pnpm test:imap` when touching IMAP/SMTP).
- Keep the `AgentMcp` entrypoint and tool response shapes compatible with `comms`.
- Version bumps use `pnpm version` (syncs `wrangler.jsonc`); Worker deploy/secrets use `pnpm run deploy:worker` (`scripts/setup-worker.mjs`). Never commit personal addresses, passwords, or OAuth tokens.
- Work lands on `main` through a pull request (merge once checks pass); never force-push.
