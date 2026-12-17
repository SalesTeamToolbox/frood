# Key Terminology

| Term | Meaning |
|------|---------|
| Orchestrator | Session that plans, delegates and judges ticket work. See `orchestrator/commands/frood-orchestrator.md`. |
| Frood server | Python application started by `frood.py` |
| Agent | A configured agent in `core/agent_manager.py` or a harness role defined under `orchestrator/agents/` |
| Ticket | Unit of work whose state and evidence are recorded by `orchestrator/bin/board.mjs` |
| Stream | Work that can pass between sessions using `orchestrator/bin/handoff.mjs` |
| Model defaults | The per-provider task categories in `core/agent_manager.py` |
| Gateway | Claude Code interface under `/gw` that routes a requested ID to one provider |
| Plugin Loader | `tools/plugin_loader.py` — auto-discovers custom Tool and ToolExtension subclasses from a directory |
| ToolContext | `tools/context.py` — dependency injection container for plugin tools and extensions |
| ToolExtension | ABC (`tools/base.py`) for augmenting an existing tool with extra parameters and pre/post hooks |
| ExtendedTool | Wrapper (`tools/base.py`) that combines a base Tool with one or more ToolExtensions |
| Skill | A `SKILL.md` package providing task-type-specific prompts and guidelines |
| Tool | An ABC-derived class (`tools/base.py`) with `execute()`, `name`, `description`, `parameters` |
| Provider | An upstream service that handles model requests |
| Sandbox | `WorkspaceSandbox` enforcing filesystem boundaries per agent |
| Command Filter | 6-layer deny-list + optional allowlist for shell command security |
| Approval Gate | Human-in-the-loop for protected actions (external API, git push, file delete, SSH connect, tunnel start) |
| Worktree | Git worktree per agent for isolated filesystem access |
| Vision delegation | Optional proxy preprocessing in `dashboard/server.py` that supplies image descriptions to text-only models |
| Knowledge Base | RAG tool for importing documents, chunking, and semantic query via embeddings |
| Vision capability | Image input support recorded in `core/model_capabilities.py` |
| App | A self-contained user application built by Frood, managed via `AppManager` |
| App Manager | `core/app_manager.py` — creates, builds, runs, stops, and serves user apps |
| App Tool | `tools/app_tool.py` — agent-facing interface for app lifecycle management |
| App Builder | Skill (`skills/builtins/app-builder/`) guiding agents through full app creation |
| App Runtime | How an app runs: `static`, `python`, `node`, or `docker` |
| App Mode | `internal` (Frood system tool) or `external` (app being developed for public release) |
| App Visibility | `private` (dashboard-only), `unlisted` (anyone with URL), `public` (listed openly) |
| App API | Agent-to-app HTTP interaction — lets Frood call a running app's endpoints via `app_api` |
| Project Interview | The `skills/builtins/project-interview/SKILL.md` prompt guides project discovery |
| Project | A higher-level grouping of related tasks with aggregate progress tracking |
| Project Manager | `core/project_manager.py` — project CRUD, task aggregation, Kanban board view |
| GitHub Device Auth | `core/github_oauth.py` — OAuth device flow for GitHub repo creation |
| Mission Control | Tabbed view ("Tasks" + "Projects") for managing work items and project progress |
| Project Spec | A discovery document produced using the project interview prompt |
