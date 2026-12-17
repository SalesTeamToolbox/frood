# Project Structure

Follow a request from its entry point. For route handlers and related tests, see [the atlas](../../docs/ATLAS.md).

| Area | Start here | What to look for |
|---|---|---|
| Startup | `frood.py`, `commands.py` | Server options, CLI setup, backup and restore |
| Configuration | `core/config.py`, `.env.example` | Settings, environment names and defaults |
| Dashboard and LLM proxy | `dashboard/server.py` | HTTP handlers and image preprocessing |
| Claude Code gateway | `dashboard/gateway.py`, `dashboard/gateway_translate.py` | Strict routing, message translation and streaming |
| Launcher and tray | `frood-cc-launcher.py`, `frood_desktop.py` | Terminal setup, gateway checks and OpenCode mode |
| Models | `core/agent_manager.py`, `providers/`, `core/model_capabilities.py` | Task defaults, discovery and vision support |
| MCP | `mcp_server.py`, `mcp_registry.py` | Registered tools, exposed names and skill prompts |
| Tools | `tools/base.py`, `tools/registry.py`, `tools/plugin_loader.py` | Interfaces, dispatch and plugin loading |
| Skills | `skills/loader.py`, `skills/builtins/` | Prompt metadata and loading rules |
| Memory | `memory/`, `tools/memory_tool.py` | Storage backends and memory operations |
| Orchestration | [Orchestrator guide](../../orchestrator/README.md) | Commands, agents, board, desk and routing |
| Tests | `tests/`, `orchestrator/tests/` | Python and Node suites |

Use [Adding new components](new-components.md) for extension points and the
[distribution review](../../docs/distribution.md) for the tool and skill inventory.
