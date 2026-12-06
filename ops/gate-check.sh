#!/usr/bin/env bash
#
# ops/gate-check.sh — scrub provider credentials from the child env, then run
# `make check "$@"`. Used as the adapter gate command (replacing plain
# `make check`) so a gate can never inherit NVIDIA_API_KEY / OPENROUTER_API_KEY
# / ZEN_API_KEY / … (or a real provider base URL) from the systemd user
# environment that board gates and ops/train.sh inherit.
#
# Sourcing defines scrub_provider_env() and does NOT run make (the guard
# below). Executing scrubs then `exec make check "$@"` so exit code and
# signals reach board.mjs unchanged. Sourcing deliberately does NOT set
# errexit: ops/train.sh sources this with `set -uo pipefail` only, and we must
# not flip the caller's shell options.

# Provider base-URL vars Settings.from_env() reads (re-derive with
# `grep -rhn '_BASE_URL' core dashboard providers tools`; add any other read).
# *_API_KEY names are matched by suffix, so dead providers are covered too.
PROVIDER_URL_VARS=(
    ZEN_BASE_URL
    OPENAI_BASE_URL
    LLM_PROXY_BASE_URL
    GATEWAY_GO_BASE_URL
    GATEWAY_ZEN_BASE_URL
    GATEWAY_NVIDIA_BASE_URL
    ANTHROPIC_BASE_URL
)

# Remove every provider credential / base URL from this shell's environment.
# Bash builtins only — never the env utility's unset or ignore-environment
# flags (those are off-limits with git anywhere).
scrub_provider_env() {
    local name
    while IFS= read -r name; do
        case "$name" in
            *_API_KEY) unset "$name" ;;
        esac
    done < <(compgen -e)
    for name in "${PROVIDER_URL_VARS[@]}"; do
        unset "$name"
    done
}

# Executed (not sourced): scrub then hand off to make check. When sourced
# (BASH_SOURCE[0] differs from $0) only scrub_provider_env() is defined.
if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
    set -euo pipefail
    scrub_provider_env
    exec make check "$@"
fi
