"""
Centralized configuration loaded from environment variables.

All settings are validated at import time so failures surface early.
"""

import json
import logging
import math
import os
import secrets
from dataclasses import dataclass
from pathlib import Path

logger = logging.getLogger("frood.config")


def _resolve_repo_path(raw: str) -> str | None:
    """Return the repo path if it exists and is a git repo, else None."""
    if not raw or not raw.strip():
        return None
    p = Path(raw).resolve()
    if p.exists() and (p / ".git").exists():
        return str(p)
    logger.info(
        "DEFAULT_REPO_PATH=%s is not a valid git repo — configure repos via the dashboard.",
        raw,
    )
    return None


# Known-insecure JWT secrets that must never be used in production
_INSECURE_JWT_SECRETS = {
    "change-me-to-a-long-random-string",
    "change-me-to-a-long-random-string-at-least-32-chars",
    "",
}


# Single definition of the NVIDIA default model id (imported everywhere else).
# Lives here because core.model_capabilities imports this module, not vice versa.
NVIDIA_DEFAULT_MODEL = "minimaxai/minimax-m3.1-flash"


@dataclass(frozen=True)
class Settings:
    """Immutable application settings derived from environment variables."""

    # API keys — active providers
    zen_api_key: str = ""  # OpenCode Zen (primary — free/paid models)
    zen_base_url: str = ""  # Zen base URL (default: https://opencode.ai/zen/v1)
    zen_rate_limit_enabled: bool = True  # Adaptive rate limiting for Zen API
    zen_rate_initial_delay: float = 2.0  # Initial delay between requests (seconds)
    zen_rate_min_delay: float = 0.5  # Minimum delay (max throughput floor)
    zen_rate_max_delay: float = 10.0  # Maximum delay on repeated rate limits
    zen_exhaustion_reset_hours: float = 1.0  # Reset exhaustion state after this many hours
    zen_default_model: str = "qwen3.6-plus-free"  # Default free model for proxy remapping
    openrouter_api_key: str = ""  # OpenRouter (200+ models, paid fallback)
    anthropic_api_key: str = ""  # Anthropic API (direct Claude access)
    openai_api_key: str = ""  # OpenAI API (direct GPT access)
    gemini_api_key: str = ""
    nvidia_api_key: str = ""  # NVIDIA API (build.nvidia.com — free/paid models)
    synthetic_api_key: str = ""  # Synthetic.new (Anthropic-compatible, autonomous agents)
    # Dead providers — keys kept for backward compat but no routing logic exists
    deepseek_api_key: str = ""
    vllm_api_key: str = ""
    cerebras_api_key: str = ""
    groq_api_key: str = ""
    mistral_api_key: str = ""
    codestral_api_key: str = ""
    sambanova_api_key: str = ""
    together_api_key: str = ""

    # Dashboard auth
    dashboard_username: str = "admin"
    dashboard_password: str = ""
    dashboard_password_hash: str = ""
    jwt_secret: str = ""
    dashboard_host: str = "127.0.0.1"
    cors_allowed_origins: str = ""  # Comma-separated origins, empty = same-origin only

    # Orchestrator
    default_repo_path: str | None = None
    max_concurrent_agents: int = 0  # 0 = auto (dynamic based on CPU/memory)
    agent_dispatch_delay: float = 2.0  # seconds between agent dispatches to prevent API burst
    tasks_json_path: str = "tasks.json"

    # Security (Phase 1)
    sandbox_enabled: bool = True
    workspace_restrict: bool = True

    # Command filter: "deny" (default deny-list) or "allowlist" (strict production mode)
    command_filter_mode: str = "deny"
    command_filter_allowlist: str = ""  # Comma-separated regex patterns (allowlist mode)

    # Approval gate
    approval_log_path: str = ".frood/approvals.jsonl"

    # Rate limiting
    login_rate_limit: int = 5  # Max login attempts per minute per IP
    max_websocket_connections: int = 50
    tool_rate_limiting_enabled: bool = True
    tool_rate_limit_overrides: str = (
        ""  # JSON: {"shell": {"max_calls": 500, "window_seconds": 3600}}
    )

    # Spending limits
    max_daily_api_spend_usd: float = 0.0  # 0 = unlimited

    # Channels (Phase 2)
    discord_bot_token: str = ""
    discord_guild_ids: str = ""  # Comma-separated guild IDs
    slack_bot_token: str = ""
    slack_app_token: str = ""
    telegram_bot_token: str = ""
    email_imap_host: str = ""
    email_imap_port: int = 993
    email_imap_user: str = ""
    email_imap_password: str = ""
    email_smtp_host: str = ""
    email_smtp_port: int = 587
    email_smtp_user: str = ""
    email_smtp_password: str = ""

    # Skills (Phase 3)
    skills_dirs: str = ""  # Comma-separated extra skill directories

    # URL policy (OpenClaw security fix)
    url_allowlist: str = ""  # Comma-separated glob patterns, e.g. "*.github.com,api.openai.com"
    url_denylist: str = ""  # Comma-separated glob patterns to always block
    max_url_requests_per_agent: int = 100  # 0 = unlimited

    # Browser control security (OpenClaw CVE fix)
    browser_gateway_token: str = ""  # Auto-generated if empty

    # Context safeguards (OpenClaw feature)
    max_context_tokens: int = 128000
    context_overflow_strategy: str = "truncate_oldest"  # truncate_oldest | summarize | error

    # Webhook notifications (OpenClaw feature)
    webhook_urls: str = ""  # Comma-separated webhook endpoints
    webhook_events: str = "task_failed,task_review,approval_requested,agent_stalled"
    notification_email_recipients: str = ""  # Comma-separated emails for critical alerts

    # Tools (Phase 4)
    brave_api_key: str = ""
    mcp_servers_json: str = ""  # Path to MCP servers config file
    cron_jobs_path: str = "cron_jobs.json"
    custom_tools_dir: str = ""  # Path to directory with custom Tool .py files

    # Dynamic model routing
    model_routing_file: str = "data/dynamic_routing.json"
    model_catalog_refresh_hours: float = 24.0  # How often to sync OpenRouter catalog
    model_trial_percentage: int = 10  # % of tasks to assign unproven models (0-100)
    model_min_trials: int = 5  # Min task completions before model gets ranked
    model_research_enabled: bool = True  # Enable web benchmark research
    model_research_interval_hours: float = 168.0  # How often to research benchmarks (168h = weekly)
    model_routing_policy: str = "balanced"  # free_only | balanced | performance
    openrouter_balance_check_hours: float = 1.0  # How often to re-check OR account balance

    # Memory (Phase 6)
    memory_dir: str = ".frood/memory"
    sessions_dir: str = ".frood/sessions"

    # Scope change detection
    scope_detection_enabled: bool = True
    scope_detection_confidence_threshold: float = 0.5

    # Qdrant vector database (optional — enhances semantic search)
    qdrant_url: str = ""  # e.g. "http://localhost:6333" for Docker, or empty for embedded
    qdrant_api_key: str = ""  # API key for Qdrant Cloud or authenticated instances
    qdrant_collection_prefix: str = "frood"  # Prefix for collection names
    qdrant_enabled: bool = False  # Set true to enable Qdrant (auto-enabled if qdrant_url is set)
    qdrant_local_path: str = ".frood/qdrant"  # Path for embedded Qdrant storage

    # Learning extraction toggle (Phase 40)
    learning_enabled: bool = True

    # Redis (optional — fast session cache + embedding cache)
    redis_url: str = ""  # e.g. "redis://localhost:6379/0"
    redis_password: str = ""
    session_ttl_days: int = 7  # TTL for session data in Redis
    embedding_cache_ttl_hours: int = 24  # TTL for cached embeddings in Redis

    # Non-code outputs (Phase 8)
    outputs_dir: str = ".frood/outputs"
    templates_dir: str = ".frood/templates"

    # Media generation (Phase 9)
    replicate_api_token: str = ""
    luma_api_key: str = ""
    images_dir: str = ".frood/images"

    # Device gateway auth (Phase 10)
    devices_file: str = ".frood/devices.jsonl"

    # SSH remote shell
    ssh_enabled: bool = False
    ssh_allowed_hosts: str = (
        ""  # Comma-separated host patterns (e.g., "*.mycompany.com,192.168.1.*")
    )
    ssh_default_key_path: str = ""  # Path to default SSH private key
    ssh_max_upload_mb: int = 50  # Max file transfer size in MB
    ssh_command_timeout: int = 120  # Per-command timeout in seconds
    ssh_strict_host_key: bool = True  # Verify SSH host keys (disable only for trusted networks)

    # Tunnel manager
    tunnel_enabled: bool = False
    tunnel_provider: str = "auto"  # auto|cloudflared|serveo|localhost.run
    tunnel_allowed_ports: str = ""  # Comma-separated ports (e.g., "8000,3000,80,443")
    tunnel_ttl_minutes: int = 60  # Auto-shutdown tunnels after this duration

    # Knowledge base / RAG
    knowledge_dir: str = ".frood/knowledge"
    knowledge_chunk_size: int = 500  # Tokens per chunk
    knowledge_chunk_overlap: int = 50  # Overlap tokens between chunks
    knowledge_max_results: int = 10  # Max results per query

    # Vision / image analysis
    vision_max_image_mb: int = 10
    vision_model: str = ""  # Override model for vision tasks (empty = auto-detect)
    # Gateway vision auto-delegation: describe an image with a vision model and
    # continue the original request with a text placeholder. Disabled by default;
    # images are only delegated to a provider named in the allowlist.
    vision_delegation_enabled: bool = False
    vision_delegation_providers: str = ""  # Comma-separated allowlist of providers

    # Chat sessions
    chat_sessions_dir: str = ".frood/chat_sessions"

    # Projects
    projects_dir: str = ".frood/projects"

    # GitHub OAuth (device flow)
    github_client_id: str = ""
    github_oauth_token: str = ""  # Stored after OAuth completes

    # Apps platform
    apps_enabled: bool = True
    apps_dir: str = "apps"
    apps_port_range_start: int = 9100
    apps_port_range_end: int = 9199
    apps_max_running: int = 5
    apps_auto_restart: bool = True
    apps_default_runtime: str = "python"
    apps_git_enabled_default: bool = False  # Default git_enabled for new apps
    apps_github_token: str = ""  # GitHub PAT for repo creation and push
    apps_default_mode: str = "internal"  # Default mode: "internal" or "external"
    apps_require_auth_default: bool = False  # Default require_auth for new apps
    apps_monitor_interval: int = 15  # Seconds between health-check polls

    # Project interview
    project_interview_enabled: bool = True
    project_interview_mode: str = "auto"  # auto=complexity-based, always, never
    project_interview_max_rounds: int = 4
    project_interview_min_complexity: str = "moderate"  # moderate or complex
    # Multi-repository management
    github_token: str = ""  # GitHub PAT for repo operations (fallback: APPS_GITHUB_TOKEN)
    repos_json_path: str = ".frood/repos.json"
    repos_clone_dir: str = ".frood/repos"  # Base directory for cloned repos

    # Security scanning (scheduled)
    security_scan_enabled: bool = True
    security_scan_interval: str = "8h"  # e.g. "8h", "6h", "12h"
    security_scan_min_severity: str = "medium"  # low, medium, high, critical
    security_scan_github_issues: bool = True

    # Agent profiles (Agent Zero-inspired)
    agent_default_profile: str = "developer"  # Name of the default agent profile
    agent_profiles_dir: str = ""  # Extra directory for user-defined profiles

    # Agent execution extensions (Agent Zero-inspired)
    extensions_dir: str = ""  # Directory for execution lifecycle hook plugins

    # Project-scoped memory
    project_memory_enabled: bool = True

    # Conversational mode (direct responses without task creation)
    conversational_enabled: bool = True  # Enable direct chat for simple messages
    conversational_model: str = ""  # Model for direct responses (empty = primary free model)

    # Per-provider paid-model authorization. Defaults: False for providers that
    # have a genuine free tier (Zen, OpenRouter, NVIDIA — only "free-first"
    # unless the operator explicitly opts in). True for providers with no free
    # tier (Anthropic, OpenAI — if you set a key for these, you already
    # understand paid usage follows).
    allow_paid_zen: bool = False  # ALLOW_PAID_ZEN
    allow_paid_openrouter: bool = False  # ALLOW_PAID_OPENROUTER
    allow_paid_nvidia: bool = False  # ALLOW_PAID_NVIDIA
    allow_paid_anthropic: bool = True  # ALLOW_PAID_ANTHROPIC
    allow_paid_openai: bool = True  # ALLOW_PAID_OPENAI

    # Memory consolidation (QUAL-01)
    consolidation_auto_threshold: float = 0.95
    consolidation_flag_threshold: float = 0.85
    consolidation_trigger_count: int = 100

    # Memory repair (Phase 1: deterministic CC flat-file checks)
    memory_repair_enabled: bool = True
    memory_repair_apply: bool = False  # dry-run default; must opt in to mutate
    memory_repair_auto_threshold: float = 0.95
    memory_repair_flag_threshold: float = 0.85
    memory_repair_stop_trigger_count: int = 5
    memory_repair_snapshot_dir: str = ".frood/memory-repair-snapshots"
    memory_repair_audit_log: str = ".frood/memory-repair-log.jsonl"
    memory_repair_harnesses: str = "claude_code"  # csv: claude_code[,codex,opencode]

    # Learning extraction (Phase 21)
    learning_min_evidence: int = 3
    learning_quarantine_confidence: float = 0.6
    # Recommendations engine (Phase 23)
    recommendations_min_observations: int = 5
    # RLM (Recursive Language Models — MIT CSAIL)
    rlm_enabled: bool = True
    rlm_threshold_tokens: int = 200_000
    rlm_environment: str = "local"  # local | docker | modal | prime
    rlm_max_depth: int = 3
    rlm_max_iterations: int = 20
    rlm_root_model: str = ""  # Override root model (empty = auto)
    rlm_sub_model: str = ""  # Override sub-call model (empty = auto)
    rlm_log_dir: str = ".frood/rlm_logs"
    rlm_verbose: bool = False
    rlm_cost_limit: float = 1.00  # USD per query
    rlm_timeout_seconds: int = 300
    rlm_docker_image: str = "python:3.11-slim"

    # Performance-based rewards (Phase rewards)
    rewards_enabled: bool = False
    rewards_silver_threshold: float = 0.65
    rewards_gold_threshold: float = 0.85
    rewards_min_observations: int = 10
    rewards_weight_success: float = 0.60
    rewards_weight_volume: float = 0.25
    rewards_weight_speed: float = 0.15
    # Per-tier resource limits (consumed by Phase 3)
    rewards_bronze_rate_limit_multiplier: float = 1.0
    rewards_silver_rate_limit_multiplier: float = 1.5
    rewards_gold_rate_limit_multiplier: float = 2.0
    rewards_bronze_max_concurrent: int = 2
    rewards_silver_max_concurrent: int = 5
    rewards_gold_max_concurrent: int = 10

    # Dashboard modes
    standalone_mode: bool = False  # Simplified dashboard mode (Claude Code only)
    mcp_tool_allowlist: str = ""  # Comma-separated tool names for /mcp/tool proxy (Phase 28)

    # N8N Workflow Integration (Phase 42)
    n8n_url: str = ""  # e.g. "http://localhost:5678"
    n8n_api_key: str = ""  # N8N API key (Settings -> n8n API)
    n8n_allow_code_nodes: bool = (
        False  # When true, n8n-nodes-base.code is unblocked in generated workflows
    )
    # N8N Pattern Offloading (Phase 43)
    n8n_pattern_threshold: int = 3  # Executions before suggesting N8N workflow
    n8n_auto_create_workflows: bool = False  # When true, create without agent confirmation

    # Claude Code pace card (read-only; reads orchestrator/bin/cc-pace.mjs)
    cc_pace_enabled: bool = True  # False -> pace reads "off", nothing is spawned
    cc_pace_node: str = "node"  # Node binary used to run cc-pace.mjs
    cc_pace_orch_home: str = ""  # ORCH_HOME passed to cc-pace.mjs when set

    # Claude Code gateway (T1 passthrough to OpenCode Go models at /gw)
    frood_gateway_token: str = (
        ""  # NEVER auto-generated: empty means the gateway refuses all requests
    )
    gateway_go_base_url: str = "https://opencode.ai/zen/go/v1"
    gateway_go_models: str = (
        "deepseek-v4.1-flash,glm-5.3-flash,kimi-k3,minimax-m3,qwen3.8-flash,kimi-k2.7-code,glm-5.3"
    )
    gateway_upstream_timeout_s: float = 600
    gateway_nvidia_base_url: str = "https://integrate.api.nvidia.com/v1"
    gateway_nvidia_models: str = (
        f"{NVIDIA_DEFAULT_MODEL},nvidia/nemotron-3.5-lightning-30b-a3b,"
        "nvidia/nemotron-3.5-super-vl-120b-a12b"
    )
    gateway_go_pace_max_pct: float = 90
    gateway_go_usage_path: str = "~/.config/orchestrator/go-usage.jsonl"
    gateway_zen_base_url: str = "https://opencode.ai/zen/v1"
    gateway_zen_models: str = "qwen3.6-plus-free,minimax-m2.5-free,nemotron-3-super-free,big-pickle"

    @classmethod
    def from_env(cls) -> "Settings":
        # Enforce secure JWT secret
        jwt_secret = os.getenv("JWT_SECRET", "")
        if jwt_secret in _INSECURE_JWT_SECRETS:
            jwt_secret = secrets.token_hex(32)
            logger.warning(
                "JWT_SECRET not set or insecure — generated a random secret. "
                "Set JWT_SECRET in .env for persistent sessions across restarts."
            )

        # Auto-generate browser gateway token if not set
        browser_gateway_token = os.getenv("BROWSER_GATEWAY_TOKEN", "")
        if not browser_gateway_token:
            browser_gateway_token = secrets.token_hex(16)
            logger.warning(
                "BROWSER_GATEWAY_TOKEN not set — generated a random token. "
                "Set BROWSER_GATEWAY_TOKEN in .env for persistent browser sessions."
            )

        # Sandbox hardening: force-enable when exposed or unconfirmed
        sandbox_enabled = os.getenv("SANDBOX_ENABLED", "true").lower() in ("true", "1", "yes")
        dashboard_host = os.getenv("DASHBOARD_HOST", "127.0.0.1")
        if not sandbox_enabled:
            if dashboard_host != "127.0.0.1":
                sandbox_enabled = True
                logger.critical(
                    "SECURITY: Forced SANDBOX_ENABLED=true — sandbox cannot be disabled "
                    "when DASHBOARD_HOST is exposed (%s).",
                    dashboard_host,
                )
            elif os.getenv("SANDBOX_DISABLE_CONFIRM", "") != "i-understand-the-risks":
                sandbox_enabled = True
                logger.warning(
                    "SECURITY: Forced SANDBOX_ENABLED=true — set "
                    "SANDBOX_DISABLE_CONFIRM=i-understand-the-risks to disable."
                )

        return cls(
            # Provider API keys — active
            zen_api_key=os.getenv("ZEN_API_KEY", ""),
            zen_base_url=os.getenv("ZEN_BASE_URL", "https://opencode.ai/zen/v1"),
            zen_rate_limit_enabled=os.getenv("ZEN_RATE_LIMIT_ENABLED", "true").lower()
            in ("true", "1", "yes"),
            zen_rate_initial_delay=float(os.getenv("ZEN_RATE_INITIAL_DELAY", "2.0")),
            zen_rate_min_delay=float(os.getenv("ZEN_RATE_MIN_DELAY", "0.5")),
            zen_rate_max_delay=float(os.getenv("ZEN_RATE_MAX_DELAY", "10.0")),
            zen_exhaustion_reset_hours=float(os.getenv("ZEN_EXHAUSTION_RESET_HOURS", "1.0")),
            zen_default_model=os.getenv("ZEN_DEFAULT_MODEL", "qwen3.6-plus-free"),
            openrouter_api_key=os.getenv("OPENROUTER_API_KEY", ""),
            anthropic_api_key=os.getenv("ANTHROPIC_API_KEY", ""),
            openai_api_key=os.getenv("OPENAI_API_KEY", ""),
            gemini_api_key=os.getenv("GEMINI_API_KEY", ""),
            nvidia_api_key=os.getenv("NVIDIA_API_KEY", ""),
            synthetic_api_key=os.getenv("SYNTHETIC_API_KEY", ""),
            # Dead providers (kept for backward compat)
            deepseek_api_key=os.getenv("DEEPSEEK_API_KEY", ""),
            vllm_api_key=os.getenv("VLLM_API_KEY", ""),
            cerebras_api_key=os.getenv("CEREBRAS_API_KEY", ""),
            groq_api_key=os.getenv("GROQ_API_KEY", ""),
            mistral_api_key=os.getenv("MISTRAL_API_KEY", ""),
            codestral_api_key=os.getenv("CODESTRAL_API_KEY", ""),
            sambanova_api_key=os.getenv("SAMBANOVA_API_KEY", ""),
            together_api_key=os.getenv("TOGETHER_API_KEY", ""),
            # Dashboard
            dashboard_username=os.getenv("DASHBOARD_USERNAME", "admin"),
            dashboard_password=os.getenv("DASHBOARD_PASSWORD", ""),
            dashboard_password_hash=os.getenv("DASHBOARD_PASSWORD_HASH", ""),
            jwt_secret=jwt_secret,
            dashboard_host=dashboard_host,
            cors_allowed_origins=os.getenv("CORS_ALLOWED_ORIGINS", ""),
            # Orchestrator
            default_repo_path=_resolve_repo_path(os.getenv("DEFAULT_REPO_PATH", "")),
            max_concurrent_agents=int(os.getenv("MAX_CONCURRENT_AGENTS", "0")),
            agent_dispatch_delay=float(os.getenv("AGENT_DISPATCH_DELAY", "2.0")),
            tasks_json_path=os.getenv("TASKS_JSON_PATH", "tasks.json"),
            # Security
            sandbox_enabled=sandbox_enabled,
            workspace_restrict=os.getenv("WORKSPACE_RESTRICT", "true").lower()
            in ("true", "1", "yes"),
            command_filter_mode=os.getenv("COMMAND_FILTER_MODE", "deny"),
            command_filter_allowlist=os.getenv("COMMAND_FILTER_ALLOWLIST", ""),
            approval_log_path=os.getenv("APPROVAL_LOG_PATH", ".frood/approvals.jsonl"),
            login_rate_limit=int(os.getenv("LOGIN_RATE_LIMIT", "5")),
            max_websocket_connections=int(os.getenv("MAX_WEBSOCKET_CONNECTIONS", "50")),
            tool_rate_limiting_enabled=os.getenv("TOOL_RATE_LIMITING_ENABLED", "true").lower()
            in ("true", "1", "yes"),
            tool_rate_limit_overrides=os.getenv("TOOL_RATE_LIMIT_OVERRIDES", ""),
            max_daily_api_spend_usd=float(os.getenv("MAX_DAILY_API_SPEND_USD", "0")),
            # Channels
            discord_bot_token=os.getenv("DISCORD_BOT_TOKEN", ""),
            discord_guild_ids=os.getenv("DISCORD_GUILD_IDS", ""),
            slack_bot_token=os.getenv("SLACK_BOT_TOKEN", ""),
            slack_app_token=os.getenv("SLACK_APP_TOKEN", ""),
            telegram_bot_token=os.getenv("TELEGRAM_BOT_TOKEN", ""),
            email_imap_host=os.getenv("EMAIL_IMAP_HOST", ""),
            email_imap_port=int(os.getenv("EMAIL_IMAP_PORT", "993")),
            email_imap_user=os.getenv("EMAIL_IMAP_USER", ""),
            email_imap_password=os.getenv("EMAIL_IMAP_PASSWORD", ""),
            email_smtp_host=os.getenv("EMAIL_SMTP_HOST", ""),
            email_smtp_port=int(os.getenv("EMAIL_SMTP_PORT", "587")),
            email_smtp_user=os.getenv("EMAIL_SMTP_USER", ""),
            email_smtp_password=os.getenv("EMAIL_SMTP_PASSWORD", ""),
            # URL policy
            url_allowlist=os.getenv("URL_ALLOWLIST", ""),
            url_denylist=os.getenv("URL_DENYLIST", ""),
            max_url_requests_per_agent=int(os.getenv("MAX_URL_REQUESTS_PER_AGENT", "100")),
            # Browser control security
            browser_gateway_token=browser_gateway_token,
            # Context safeguards
            max_context_tokens=int(os.getenv("MAX_CONTEXT_TOKENS", "128000")),
            context_overflow_strategy=os.getenv("CONTEXT_OVERFLOW_STRATEGY", "truncate_oldest"),
            # Webhook notifications
            webhook_urls=os.getenv("WEBHOOK_URLS", ""),
            webhook_events=os.getenv(
                "WEBHOOK_EVENTS", "task_failed,task_review,approval_requested,agent_stalled"
            ),
            notification_email_recipients=os.getenv("NOTIFICATION_EMAIL_RECIPIENTS", ""),
            # Skills
            skills_dirs=os.getenv("SKILLS_DIRS", ""),
            # Tools
            brave_api_key=os.getenv("BRAVE_API_KEY", ""),
            mcp_servers_json=os.getenv("MCP_SERVERS_JSON", ""),
            cron_jobs_path=os.getenv("CRON_JOBS_PATH", "cron_jobs.json"),
            custom_tools_dir=os.getenv("CUSTOM_TOOLS_DIR", ""),
            # Dynamic model routing
            model_routing_file=os.getenv("MODEL_ROUTING_FILE", "data/dynamic_routing.json"),
            model_catalog_refresh_hours=float(os.getenv("MODEL_CATALOG_REFRESH_HOURS", "24")),
            model_trial_percentage=int(os.getenv("MODEL_TRIAL_PERCENTAGE", "10")),
            model_min_trials=int(os.getenv("MODEL_MIN_TRIALS", "5")),
            model_research_enabled=os.getenv("MODEL_RESEARCH_ENABLED", "true").lower()
            in ("true", "1", "yes"),
            model_research_interval_hours=float(os.getenv("MODEL_RESEARCH_INTERVAL_HOURS", "168")),
            model_routing_policy=os.getenv("MODEL_ROUTING_POLICY", "balanced"),
            openrouter_balance_check_hours=float(
                os.getenv("OPENROUTER_BALANCE_CHECK_HOURS", "1.0")
            ),
            # Per-provider paid-model authorization (probe-classifier plan).
            allow_paid_zen=os.getenv("ALLOW_PAID_ZEN", "false").lower() in ("true", "1", "yes"),
            allow_paid_openrouter=os.getenv("ALLOW_PAID_OPENROUTER", "false").lower()
            in ("true", "1", "yes"),
            allow_paid_nvidia=os.getenv("ALLOW_PAID_NVIDIA", "false").lower()
            in ("true", "1", "yes"),
            allow_paid_anthropic=os.getenv("ALLOW_PAID_ANTHROPIC", "true").lower()
            in ("true", "1", "yes"),
            allow_paid_openai=os.getenv("ALLOW_PAID_OPENAI", "true").lower()
            in ("true", "1", "yes"),
            # Memory
            memory_dir=os.getenv("MEMORY_DIR", ".frood/memory"),
            sessions_dir=os.getenv("SESSIONS_DIR", ".frood/sessions"),
            # Scope change detection
            scope_detection_enabled=os.getenv("SCOPE_DETECTION_ENABLED", "true").lower()
            in ("true", "1", "yes"),
            scope_detection_confidence_threshold=float(
                os.getenv("SCOPE_DETECTION_CONFIDENCE_THRESHOLD", "0.5")
            ),
            # Qdrant
            qdrant_url=os.getenv("QDRANT_URL", ""),
            qdrant_api_key=os.getenv("QDRANT_API_KEY", ""),
            qdrant_collection_prefix=os.getenv("QDRANT_COLLECTION_PREFIX", "frood"),
            qdrant_enabled=os.getenv("QDRANT_ENABLED", "").lower() in ("true", "1", "yes")
            or bool(os.getenv("QDRANT_URL", "")),
            qdrant_local_path=os.getenv("QDRANT_LOCAL_PATH", ".frood/qdrant"),
            # Redis
            redis_url=os.getenv("REDIS_URL", ""),
            redis_password=os.getenv("REDIS_PASSWORD", ""),
            session_ttl_days=int(os.getenv("SESSION_TTL_DAYS", "7")),
            embedding_cache_ttl_hours=int(os.getenv("EMBEDDING_CACHE_TTL_HOURS", "24")),
            # Non-code outputs
            outputs_dir=os.getenv("OUTPUTS_DIR", ".frood/outputs"),
            templates_dir=os.getenv("TEMPLATES_DIR", ".frood/templates"),
            # Media generation
            replicate_api_token=os.getenv("REPLICATE_API_TOKEN", ""),
            luma_api_key=os.getenv("LUMA_API_KEY", ""),
            images_dir=os.getenv("IMAGES_DIR", ".frood/images"),
            # Device gateway auth
            devices_file=os.getenv("DEVICES_FILE", ".frood/devices.jsonl"),
            # Project interview
            project_interview_enabled=os.getenv("PROJECT_INTERVIEW_ENABLED", "true").lower()
            in ("true", "1", "yes"),
            project_interview_mode=os.getenv("PROJECT_INTERVIEW_MODE", "auto"),
            project_interview_max_rounds=int(os.getenv("PROJECT_INTERVIEW_MAX_ROUNDS", "4")),
            project_interview_min_complexity=os.getenv(
                "PROJECT_INTERVIEW_MIN_COMPLEXITY", "moderate"
            ),
            # Multi-repository management
            github_token=os.getenv("GITHUB_TOKEN", os.getenv("APPS_GITHUB_TOKEN", "")),
            repos_json_path=os.getenv("REPOS_JSON_PATH", ".frood/repos.json"),
            repos_clone_dir=os.getenv("REPOS_CLONE_DIR", ".frood/repos"),
            # Security scanning
            security_scan_enabled=os.getenv("SECURITY_SCAN_ENABLED", "true").lower()
            in ("true", "1", "yes"),
            security_scan_interval=os.getenv("SECURITY_SCAN_INTERVAL", "8h"),
            security_scan_min_severity=os.getenv("SECURITY_SCAN_MIN_SEVERITY", "medium"),
            security_scan_github_issues=os.getenv("SECURITY_SCAN_GITHUB_ISSUES", "true").lower()
            in ("true", "1", "yes"),
            # Agent profiles
            agent_default_profile=os.getenv("AGENT_DEFAULT_PROFILE", "developer"),
            agent_profiles_dir=os.getenv("AGENT_PROFILES_DIR", ""),
            # Agent execution extensions
            extensions_dir=os.getenv("EXTENSIONS_DIR", ""),
            # Project-scoped memory
            project_memory_enabled=os.getenv("PROJECT_MEMORY_ENABLED", "true").lower()
            in ("true", "1", "yes"),
            # Conversational mode
            conversational_enabled=os.getenv("CONVERSATIONAL_ENABLED", "true").lower()
            in ("true", "1", "yes"),
            conversational_model=os.getenv("CONVERSATIONAL_MODEL", ""),
            # Learning extraction
            learning_enabled=os.getenv("LEARNING_ENABLED", "true").lower() in ("true", "1", "yes"),
            learning_min_evidence=int(os.getenv("LEARNING_MIN_EVIDENCE", "3")),
            learning_quarantine_confidence=float(
                os.getenv("LEARNING_QUARANTINE_CONFIDENCE", "0.6")
            ),
            # Recommendations engine (Phase 23)
            recommendations_min_observations=int(
                os.getenv("RECOMMENDATIONS_MIN_OBSERVATIONS", "5")
            ),
            # RLM (Recursive Language Models)
            rlm_enabled=os.getenv("RLM_ENABLED", "true").lower() in ("true", "1", "yes"),
            rlm_threshold_tokens=int(os.getenv("RLM_THRESHOLD_TOKENS", "200000")),
            rlm_environment=os.getenv("RLM_ENVIRONMENT", "local"),
            rlm_max_depth=int(os.getenv("RLM_MAX_DEPTH", "3")),
            rlm_max_iterations=int(os.getenv("RLM_MAX_ITERATIONS", "20")),
            rlm_root_model=os.getenv("RLM_ROOT_MODEL", ""),
            rlm_sub_model=os.getenv("RLM_SUB_MODEL", ""),
            rlm_log_dir=os.getenv("RLM_LOG_DIR", ".frood/rlm_logs"),
            rlm_verbose=os.getenv("RLM_VERBOSE", "false").lower() in ("true", "1", "yes"),
            rlm_cost_limit=float(os.getenv("RLM_COST_LIMIT", "1.00")),
            rlm_timeout_seconds=int(os.getenv("RLM_TIMEOUT_SECONDS", "300")),
            rlm_docker_image=os.getenv("RLM_DOCKER_IMAGE", "python:3.11-slim"),
            # SSH remote shell
            ssh_enabled=os.getenv("SSH_ENABLED", "false").lower() in ("true", "1", "yes"),
            ssh_allowed_hosts=os.getenv("SSH_ALLOWED_HOSTS", ""),
            ssh_default_key_path=os.getenv("SSH_DEFAULT_KEY_PATH", ""),
            ssh_max_upload_mb=int(os.getenv("SSH_MAX_UPLOAD_MB", "50")),
            ssh_command_timeout=int(os.getenv("SSH_COMMAND_TIMEOUT", "120")),
            ssh_strict_host_key=os.getenv("SSH_STRICT_HOST_KEY", "true").lower()
            in ("true", "1", "yes"),
            # Tunnel manager
            tunnel_enabled=os.getenv("TUNNEL_ENABLED", "false").lower() in ("true", "1", "yes"),
            tunnel_provider=os.getenv("TUNNEL_PROVIDER", "auto"),
            tunnel_allowed_ports=os.getenv("TUNNEL_ALLOWED_PORTS", ""),
            tunnel_ttl_minutes=int(os.getenv("TUNNEL_TTL_MINUTES", "60")),
            # Knowledge base / RAG
            knowledge_dir=os.getenv("KNOWLEDGE_DIR", ".frood/knowledge"),
            knowledge_chunk_size=int(os.getenv("KNOWLEDGE_CHUNK_SIZE", "500")),
            knowledge_chunk_overlap=int(os.getenv("KNOWLEDGE_CHUNK_OVERLAP", "50")),
            knowledge_max_results=int(os.getenv("KNOWLEDGE_MAX_RESULTS", "10")),
            # Vision / image analysis
            vision_max_image_mb=int(os.getenv("VISION_MAX_IMAGE_MB", "10")),
            vision_model=os.getenv("VISION_MODEL", ""),
            vision_delegation_enabled=os.getenv("VISION_DELEGATION_ENABLED", "false").lower()
            in ("true", "1", "yes"),
            vision_delegation_providers=os.getenv("VISION_DELEGATION_PROVIDERS", ""),
            # Chat sessions
            chat_sessions_dir=os.getenv("CHAT_SESSIONS_DIR", ".frood/chat_sessions"),
            # Projects
            projects_dir=os.getenv("PROJECTS_DIR", ".frood/projects"),
            # GitHub OAuth
            github_client_id=os.getenv("GITHUB_CLIENT_ID", ""),
            github_oauth_token=os.getenv("GITHUB_OAUTH_TOKEN", ""),
            # Apps platform
            apps_enabled=os.getenv("APPS_ENABLED", "true").lower() in ("true", "1", "yes"),
            apps_dir=os.getenv("APPS_DIR", "apps"),
            apps_port_range_start=int(os.getenv("APPS_PORT_RANGE_START", "9100")),
            apps_port_range_end=int(os.getenv("APPS_PORT_RANGE_END", "9199")),
            apps_max_running=int(os.getenv("APPS_MAX_RUNNING", "5")),
            apps_auto_restart=os.getenv("APPS_AUTO_RESTART", "true").lower()
            in ("true", "1", "yes"),
            apps_default_runtime=os.getenv("APPS_DEFAULT_RUNTIME", "python"),
            apps_git_enabled_default=os.getenv("APPS_GIT_ENABLED_DEFAULT", "false").lower()
            in ("true", "1", "yes"),
            apps_github_token=os.getenv("APPS_GITHUB_TOKEN", ""),
            apps_default_mode=os.getenv("APPS_DEFAULT_MODE", "internal"),
            apps_require_auth_default=os.getenv("APPS_REQUIRE_AUTH_DEFAULT", "false").lower()
            in ("true", "1", "yes"),
            apps_monitor_interval=int(os.getenv("APPS_MONITOR_INTERVAL", "15")),
            # Memory consolidation (QUAL-01)
            consolidation_auto_threshold=float(os.getenv("CONSOLIDATION_AUTO_THRESHOLD", "0.95")),
            consolidation_flag_threshold=float(os.getenv("CONSOLIDATION_FLAG_THRESHOLD", "0.85")),
            consolidation_trigger_count=int(os.getenv("CONSOLIDATION_TRIGGER_COUNT", "100")),
            # Memory repair (Phase 1)
            memory_repair_enabled=os.getenv("MEMORY_REPAIR_ENABLED", "true").lower()
            in ("true", "1", "yes"),
            memory_repair_apply=os.getenv("MEMORY_REPAIR_APPLY", "false").lower()
            in ("true", "1", "yes"),
            memory_repair_auto_threshold=float(os.getenv("MEMORY_REPAIR_AUTO_THRESHOLD", "0.95")),
            memory_repair_flag_threshold=float(os.getenv("MEMORY_REPAIR_FLAG_THRESHOLD", "0.85")),
            memory_repair_stop_trigger_count=int(
                os.getenv("MEMORY_REPAIR_STOP_TRIGGER_COUNT", "5")
            ),
            memory_repair_snapshot_dir=os.getenv(
                "MEMORY_REPAIR_SNAPSHOT_DIR", ".frood/memory-repair-snapshots"
            ),
            memory_repair_audit_log=os.getenv(
                "MEMORY_REPAIR_AUDIT_LOG", ".frood/memory-repair-log.jsonl"
            ),
            memory_repair_harnesses=os.getenv("MEMORY_REPAIR_HARNESSES", "claude_code"),
            # Performance-based rewards
            rewards_enabled=os.getenv("REWARDS_ENABLED", "false").lower() in ("true", "1", "yes"),
            rewards_silver_threshold=float(os.getenv("REWARDS_SILVER_THRESHOLD", "0.65")),
            rewards_gold_threshold=float(os.getenv("REWARDS_GOLD_THRESHOLD", "0.85")),
            rewards_min_observations=int(os.getenv("REWARDS_MIN_OBSERVATIONS", "10")),
            rewards_weight_success=float(os.getenv("REWARDS_WEIGHT_SUCCESS", "0.60")),
            rewards_weight_volume=float(os.getenv("REWARDS_WEIGHT_VOLUME", "0.25")),
            rewards_weight_speed=float(os.getenv("REWARDS_WEIGHT_SPEED", "0.15")),
            rewards_bronze_rate_limit_multiplier=float(
                os.getenv("REWARDS_BRONZE_RATE_LIMIT_MULTIPLIER", "1.0")
            ),
            rewards_silver_rate_limit_multiplier=float(
                os.getenv("REWARDS_SILVER_RATE_LIMIT_MULTIPLIER", "1.5")
            ),
            rewards_gold_rate_limit_multiplier=float(
                os.getenv("REWARDS_GOLD_RATE_LIMIT_MULTIPLIER", "2.0")
            ),
            rewards_bronze_max_concurrent=int(os.getenv("REWARDS_BRONZE_MAX_CONCURRENT", "2")),
            rewards_silver_max_concurrent=int(os.getenv("REWARDS_SILVER_MAX_CONCURRENT", "5")),
            rewards_gold_max_concurrent=int(os.getenv("REWARDS_GOLD_MAX_CONCURRENT", "10")),
            standalone_mode=os.getenv("STANDALONE_MODE", "false").lower() in ("true", "1", "yes"),
            mcp_tool_allowlist=os.getenv("MCP_TOOL_ALLOWLIST", ""),
            # N8N Workflow Integration (Phase 42)
            n8n_url=os.getenv("N8N_URL", "").rstrip("/"),
            n8n_api_key=os.getenv("N8N_API_KEY", ""),
            n8n_allow_code_nodes=os.getenv("N8N_ALLOW_CODE_NODES", "false").lower()
            in ("true", "1", "yes"),
            # N8N Pattern Offloading (Phase 43)
            n8n_pattern_threshold=int(os.getenv("N8N_PATTERN_THRESHOLD", "3")),
            n8n_auto_create_workflows=os.getenv("N8N_AUTO_CREATE_WORKFLOWS", "false").lower()
            in ("true", "1", "yes"),
            # Claude Code pace card
            cc_pace_enabled=os.getenv("CC_PACE_ENABLED", "true").lower() in ("true", "1", "yes"),
            cc_pace_node=os.getenv("CC_PACE_NODE", "node"),
            cc_pace_orch_home=os.getenv("CC_PACE_ORCH_HOME", ""),
            # Claude Code gateway (fail closed: empty token refuses every request)
            frood_gateway_token=os.getenv("FROOD_GATEWAY_TOKEN", ""),
            gateway_go_base_url=os.getenv("GATEWAY_GO_BASE_URL", "https://opencode.ai/zen/go/v1"),
            gateway_go_models=os.getenv(
                "GATEWAY_GO_MODELS",
                "deepseek-v4.1-flash,glm-5.3-flash,kimi-k3,minimax-m3,"
                "qwen3.8-flash,kimi-k2.7-code,glm-5.3",
            ),
            gateway_upstream_timeout_s=float(os.getenv("GATEWAY_UPSTREAM_TIMEOUT_S", "600")),
            gateway_nvidia_base_url=os.getenv(
                "GATEWAY_NVIDIA_BASE_URL", "https://integrate.api.nvidia.com/v1"
            ),
            gateway_nvidia_models=os.getenv(
                "GATEWAY_NVIDIA_MODELS",
                f"{NVIDIA_DEFAULT_MODEL},nvidia/nemotron-3.5-lightning-30b-a3b,"
                "nvidia/nemotron-3.5-super-vl-120b-a12b",
            ),
            gateway_zen_base_url=os.getenv("GATEWAY_ZEN_BASE_URL", "https://opencode.ai/zen/v1"),
            gateway_zen_models=os.getenv(
                "GATEWAY_ZEN_MODELS",
                "qwen3.6-plus-free,minimax-m2.5-free,nemotron-3-super-free,big-pickle",
            ),
            gateway_go_pace_max_pct=float(os.getenv("GATEWAY_GO_PACE_MAX_PCT", "90")),
            gateway_go_usage_path=os.getenv(
                "GATEWAY_GO_USAGE_PATH", "~/.config/orchestrator/go-usage.jsonl"
            ),
        )

    def is_paid_allowed(self, provider: str) -> bool:
        """Return True if paid-tier models for a provider are authorized.

        Honors ``model_routing_policy`` as a global override:
          - ``free_only``: paid always blocked (returns False)
          - ``performance``: paid always allowed (returns True if key configured)
          - ``balanced`` (default): per-provider ``allow_paid_<name>`` flag wins
        """
        policy = (self.model_routing_policy or "balanced").lower()
        if policy == "free_only":
            return False
        if policy == "performance":
            return True
        return bool(getattr(self, f"allow_paid_{provider}", False))

    def get_discord_guild_ids(self) -> list[int]:
        """Parse comma-separated guild IDs."""
        if not self.discord_guild_ids:
            return []
        return [int(g.strip()) for g in self.discord_guild_ids.split(",") if g.strip()]

    def get_skills_dirs(self) -> list[str]:
        """Parse comma-separated extra skill directories."""
        if not self.skills_dirs:
            return []
        return [d.strip() for d in self.skills_dirs.split(",") if d.strip()]

    def get_mcp_servers(self) -> dict:
        """Load MCP server configurations from JSON file."""
        if not self.mcp_servers_json:
            return {}
        path = Path(self.mcp_servers_json)
        if not path.exists():
            return {}
        try:
            return json.loads(path.read_text())
        except (json.JSONDecodeError, OSError):
            return {}

    def get_cors_origins(self) -> list[str]:
        """Parse comma-separated CORS allowed origins."""
        if not self.cors_allowed_origins:
            return []
        return [o.strip() for o in self.cors_allowed_origins.split(",") if o.strip()]

    def get_url_allowlist(self) -> list[str]:
        """Parse comma-separated URL allowlist patterns."""
        if not self.url_allowlist:
            return []
        return [p.strip() for p in self.url_allowlist.split(",") if p.strip()]

    def get_url_denylist(self) -> list[str]:
        """Parse comma-separated URL denylist patterns."""
        if not self.url_denylist:
            return []
        return [p.strip() for p in self.url_denylist.split(",") if p.strip()]

    def get_webhook_urls(self) -> list[str]:
        """Parse comma-separated webhook URLs."""
        if not self.webhook_urls:
            return []
        return [u.strip() for u in self.webhook_urls.split(",") if u.strip()]

    def get_webhook_events(self) -> list[str]:
        """Parse comma-separated webhook event types."""
        if not self.webhook_events:
            return []
        return [e.strip() for e in self.webhook_events.split(",") if e.strip()]

    def get_notification_email_recipients(self) -> list[str]:
        """Parse comma-separated email recipients."""
        if not self.notification_email_recipients:
            return []
        return [e.strip() for e in self.notification_email_recipients.split(",") if e.strip()]

    def get_ssh_allowed_hosts(self) -> list[str]:
        """Parse comma-separated SSH allowed host patterns."""
        if not self.ssh_allowed_hosts:
            return []
        return [h.strip() for h in self.ssh_allowed_hosts.split(",") if h.strip()]

    def get_tunnel_allowed_ports(self) -> list[int]:
        """Parse comma-separated tunnel allowed ports."""
        if not self.tunnel_allowed_ports:
            return []
        return [int(p.strip()) for p in self.tunnel_allowed_ports.split(",") if p.strip()]

    def get_security_scan_interval_seconds(self) -> float:
        """Parse security scan interval string to seconds (e.g. '8h' -> 28800).

        Clamped to [1 h, 7 d]. Empty/unset returns 8 h silently. Unparseable or
        non-finite values (junk, nan, inf, 1e400, ...) return 8 h with a warning.
        Out-of-range values are clamped to the nearest bound with a warning.
        Warns on logger ``frood.config`` on every out-of-range call.
        """
        MIN_SECONDS = 3600.0  # 1 h
        MAX_SECONDS = 604800.0  # 7 d
        DEFAULT_SECONDS = 28800.0  # 8 h

        raw = self.security_scan_interval
        s = raw.strip().lower()
        if not s:
            # Unset — use the default silently.
            return DEFAULT_SECONDS
        try:
            if s.endswith("h"):
                v = float(s[:-1]) * 3600
            elif s.endswith("m"):
                v = float(s[:-1]) * 60
            elif s.endswith("d"):
                v = float(s[:-1]) * 86400
            elif s.endswith("s"):
                v = float(s[:-1])
            else:
                v = float(s)
        except ValueError:
            logger.warning(
                "SECURITY_SCAN_INTERVAL=%r out of range; using %ds",
                raw,
                int(DEFAULT_SECONDS),
            )
            return DEFAULT_SECONDS
        if not math.isfinite(v):
            logger.warning(
                "SECURITY_SCAN_INTERVAL=%r out of range; using %ds",
                raw,
                int(DEFAULT_SECONDS),
            )
            return DEFAULT_SECONDS
        if v < MIN_SECONDS:
            logger.warning(
                "SECURITY_SCAN_INTERVAL=%r out of range; using %ds",
                raw,
                int(MIN_SECONDS),
            )
            return MIN_SECONDS
        if v > MAX_SECONDS:
            logger.warning(
                "SECURITY_SCAN_INTERVAL=%r out of range; using %ds",
                raw,
                int(MAX_SECONDS),
            )
            return MAX_SECONDS
        return v

    def validate_dashboard_auth(self) -> list[str]:
        """Validate dashboard auth configuration. Returns list of warnings."""
        warnings = []
        if not self.dashboard_password and not self.dashboard_password_hash:
            warnings.append(
                "No dashboard password configured (DASHBOARD_PASSWORD or "
                "DASHBOARD_PASSWORD_HASH). Dashboard login will be disabled."
            )
        if self.dashboard_password and not self.dashboard_password_hash:
            warnings.append(
                "Using plaintext DASHBOARD_PASSWORD. Set DASHBOARD_PASSWORD_HASH "
                'for production. Generate: python -c "import bcrypt; '
                "print(bcrypt.hashpw(b'yourpassword', bcrypt.gensalt()).decode())\""
            )
        # Diagnostic info (never log the actual password)
        if self.dashboard_password:
            pw = self.dashboard_password
            masked = pw[0] + "*" * (len(pw) - 2) + pw[-1] if len(pw) > 2 else "***"
            warnings.append(
                f"Auth config: username='{self.dashboard_username}', "
                f"password={masked} (len={len(pw)}), hash={'set' if self.dashboard_password_hash else 'not set'}"
            )
        elif self.dashboard_password_hash:
            warnings.append(
                f"Auth config: username='{self.dashboard_username}', "
                f"password=not set, hash=set (bcrypt)"
            )
        return warnings

    @classmethod
    def reload_from_env(cls) -> None:
        """Hot-reload the global settings singleton from environment variables.

        Uses object.__setattr__ to update the frozen dataclass in-place,
        ensuring all modules that imported ``settings`` by name see the
        new values without needing to re-import.

        After loading the .env file, admin-configured keys from
        .frood/settings.json are re-applied so they are never overwritten
        by placeholder values that may exist in .env (e.g. the setup wizard
        writes ``OPENROUTER_API_KEY=sk-or-xxxxx`` as a placeholder, and any
        call to reload_from_env would restore that placeholder, discarding the
        real key the user saved via the admin UI).
        """
        from dotenv import load_dotenv

        load_dotenv(Path(__file__).parent.parent / ".env", override=True)

        # Re-apply admin-configured keys after load_dotenv so .env placeholders
        # cannot silently overwrite them.
        _key_store_path = Path(__file__).parent.parent / ".frood" / "settings.json"
        if _key_store_path.exists():
            try:
                _admin_keys = json.loads(_key_store_path.read_text()).get("api_keys", {})
                for _k, _v in _admin_keys.items():
                    if _k and _v:
                        # Decrypt the value before setting in environment
                        from core.encryption import decrypt_value

                        secret = os.getenv("JWT_SECRET", "")
                        decrypted_value = decrypt_value(_v, secret) if secret else _v
                        os.environ[_k] = decrypted_value
            except Exception:
                pass  # Non-fatal — .env values are used as fallback

        new = cls.from_env()
        for field_name in cls.__dataclass_fields__:
            object.__setattr__(settings, field_name, getattr(new, field_name))


# Singleton — import this everywhere
settings = Settings.from_env()
