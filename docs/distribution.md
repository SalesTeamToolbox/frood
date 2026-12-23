# What Frood ships (and what it does not)

Frood's public distribution keeps what is useful to any Frood user and drops what current harnesses (Claude Code,
Codex, OpenCode, Copilot) already do natively, or that only one operator's machine needs. This page records the
last review. **KEEP** means shipped; **REMOVE** means deleted because a harness covers it or nothing used it;
**PRIVATE** means kept by the maintainer outside the repository. Items marked *flag* were uncertain and stay until
someone decides.

## MCP tools (`tools/`)

The MCP server registers six tools. Everything else under `tools/` was retired from the server on 2026-11-11
("Frood is a memory tool") and was only imported by its own tests.

| Item | Verdict | Reason |
|---|---|---|
| Codex project setup | KEEP | `bash setup.sh` writes `.codex/config.toml` and `.codex/hooks.json`. Trust the project and approve hooks in the Codex TUI on first use and whenever they change. Disable desktop external-agent import for the repo or rerun setup after import. |
| Codex hook compatibility (`.claude/hooks/hook_compat.py`) | KEEP | Lets the same project hooks read Codex payloads (`apply_patch` edits, the payload `cwd`) and lets the Stop hooks learn from Claude Code and Codex transcripts. |
| `memory_tool`, `knowledge_tool`, `context_assembler`, `behaviour_tool`, `node_sync`, `python_exec` | KEEP | The registered MCP tools. |
| `base`, `registry`, `context`, `plugin_loader`, `cron`, `__init__` | KEEP | Imported by `frood.py`, `mcp_registry.py` and the tests. |
| `security_analyzer`, `security_audit` | KEEP | Imported by `core/security_scanner.py` (dashboard security scan). |
| `filesystem`, `shell` | KEEP, *flag* | Harnesses do this natively, but the sandbox and command-filter test suites exercise them. |
| `skill_bridge`, `persona_tool`, `dynamic_tool`, `app_tool`, `app_test_tool` | KEEP, *flag* | Unregistered, but still imported by CLI-setup, Apps-platform or dynamic-tool tests. Needs an owner decision. |
| `git_tool`, `grep_tool`, `diff_tool`, `linter_tool`, `test_runner`, `docker_tool`, `file_watcher`, `pr_generator`, `dependency_audit`, `repo_map`, `code_intel`, `outline_tool` | REMOVE | Git, search, lint, test, repo-map and code-intel are native to every harness. |
| `web_search`, `http_client`, `domain_cooldown`, `browser_tool`, `tunnel_tool`, `ssh_tool` | REMOVE | Web, browser and SSH access are native to harnesses. |
| `subagent`, `team_tool`, `workflow_tool`, `notify_tool`, `mcp_client`, `project_interview` | REMOVE | Subagents and orchestration are native, and the orchestrator covers the rest. Never registered. |
| `image_gen`, `video_gen`, `vision_tool` | REMOVE | Not registered. Vision for text-only models is the gateway's job (`docs/gateway.md`). |
| `content_analyzer`, `data_tool`, `template_tool`, `scoring_tool`, `summarizer_tool`, `unified_context`, `email_send_tool` | REMOVE | Retired 2026-11-11 as redundant or unused. |
| `n8n_workflow`, `n8n_create_workflow`, `n8n_templates/` | REMOVE | Retired; the n8n compose file stays for people who want it. |

## Skills

| Item | Verdict | Reason |
|---|---|---|
| `skills/builtins/*` (27, served as MCP prompts) | KEEP | Domain and Frood-specific skills. |
| `skills/builtins/cowork` and `scripts/cowork/` | KEEP, *flag* | Describes a VPS coworker daemon; `core/work_order.py` is tied to it. Looks operator-specific. |
| `skills/reference/*` (6 checklists) | KEEP, *flag* | Overlaps the `debugging`, `refactoring`, `security-audit`, `performance`, `data-analysis`, `documentation` builtins; nothing loads them. |
| `skills/archive/*` (21) | REMOVE | Already excluded from loading; the changelog marks them native to harnesses or replaced by the orchestrator. |
| `.claude/skills/add-provider`, `add-tool`, `add-pitfall`, `test-coverage` | KEEP | Contributor scaffolding for this repo. |
| `.claude/skills/deploy`, `prod-check` | PRIVATE | Hard-wired to one operator's production server (host and port in the text). |

## Commands and plugins

| Item | Verdict | Reason |
|---|---|---|
| `orchestrator/commands/*` (`frood-orchestrator`, `-gauntlet`, `-ticket`, `-next`, `-handback`, `-desk`, `-harness`, `-learn`, `-egm-*`, `-model-router-refresh`) | KEEP | The orchestrator's interface. |
| `.claude/commands/frood-board`, `-cc`, `-egm`, `-health`, `-peer-mail`, `-setup`, `-train` | KEEP | Thin wrappers over shipped scripts. |
| `.claude/commands/frood-deploy` | PRIVATE | Delegates to `orchestrator/ops/deploy`, which is not in the repo. |
| `.claude/commands/mcp-activate`, `mcp-deactivate`, `mcp-status` | REMOVE | Claude Code has `/mcp` natively. |
| `orchestrator/agents/worker-kaggle.md`, `critic-kaggle.md`, `orchestrator/bin/kaggle-*.mjs`, `kq-*.mjs` | KEEP, *flag* | Opt-in and probe-gated: unused unless you run your own Kaggle Qwen box. Built for the maintainer's notebook. |
| `orchestrator/bakeoffs.json` | KEEP | Critic bake-off records. The board reads them to decide which critic models may sign off. |
| `plugins/frood-vision` | KEEP | OpenCode vision plugin, documented in `docs/gateway.md`. |
| `agents/profiles/*` | KEEP, *flag* | Agent profiles for the dashboard; not reviewed in depth. |

## Repository clutter

| Item | Verdict | Reason |
|---|---|---|
| `dump.rdb`, `Run as Administrator`, `check_api_response.py`, `check_dashboard.py`, `check_dashboard_detailed.py`, `check_node.ps1`, `test_frood.ps1` | PRIVATE | A Redis dump and local scratch scripts at the repo root; nothing imports them. |
| `docs/synthetic_dynamic_models.md`, `scripts/test_synthetic_api.py` | REMOVE | Describe a provider module that is no longer in the tree. |
| `agent42*`, `cc*.bat`, `claude.bat`, `zen-claude.*`, `winsw.exe`, `frood-nginx-*.conf`, `install-agent42-service.*`, `run-agent42-proxy.bat` (repo root) | KEEP, *flag* | Old Windows and nginx leftovers under the previous project name. Left alone; candidates for a later cleanup. |
