# Contributing to Frood

Thanks for helping. Frood is MIT-licensed and small enough that most changes are one focused pull request.

## The short version

1. Fork the repo and create a branch (`git checkout -b feature/my-change`).
2. Set up a dev environment:

   ```bash
   python -m venv .venv && source .venv/bin/activate
   make install-dev
   ```

3. Make your change. New modules need a `tests/test_*.py`.
4. Run `make check` for Ruff and pytest. Changes under `orchestrator/` also trigger the Node suite.
   Install its dependencies first with `npm ci --prefix orchestrator` so the Copilot runner tests can run.
5. Open a pull request against `main` with a clear description of what changed and how you checked it.

CI (`.github/workflows/`) runs lint, tests, a security scan and a secret scan on every pull request.

## Ground rules

- **All I/O is async.** Use `aiofiles`, `httpx` and `asyncio` in tools; no blocking calls.
- **Config is frozen.** Add settings to the `Settings` dataclass in `core/config.py`, read them in `from_env()`, and
  document them in `.env.example`.
- **Degrade, don't crash.** Redis, Qdrant, MCP and every provider key are optional.
- **Sandbox stays on.** Validate paths through `sandbox.resolve_path()`.
- **No secrets in the tree.** Keys, tokens, home-directory paths and personal data never go into tracked files, tests,
  docs or commit messages. The repo's secret scan will block them, and so will the maintainers.
- **Style.** Ruff for lint and format (100 columns), type hints encouraged. `make format` fixes most things.

## Where things live

| You want to change | Look in |
|---|---|
| Routing, config, sandbox | `core/` |
| Provider adapters | `providers/` |
| HTTP API, gateway, dashboard backend | `dashboard/` (the route map is `docs/ATLAS.md`, checked by `tests/test_atlas.py`) |
| MCP server and its tools | `mcp_server.py`, `tools/` |
| Skills | `skills/builtins/` (a folder with a `SKILL.md`) |
| The orchestrator (commands, agents, board, desk) | `orchestrator/` (see its README; tests are `node --test`) |

If you change a route or a script that `docs/ATLAS.md` describes, update the atlas entry in the same pull request.

## Tests

```bash
make test               # full pytest suite (waits for the box-wide suite lock where installed)
make test-security      # security-focused tests
cd orchestrator && npm ci && npm test   # orchestrator suites
```

Run one heavy suite at a time on a small machine.

## Reporting issues

Open a GitHub issue with what you ran, what you expected and what happened. For a security problem, do not open a
public issue; email security@salesteamtoolbox.com.

## Learning reports (optional, advanced)

`/frood-learn` reviews real session artifacts and writes findings (`node bin/frood-learn.mjs --help`). Its
`--propose` flag is meant to send findings to a community PR service that is **not deployed yet**, so for now it
exits non-zero. Turn findings into a normal pull request instead.
