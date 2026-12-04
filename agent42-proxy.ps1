# agent42-proxy.ps1 — retired.
# The old Frood LLM proxy setup is retired; use the gateway launcher instead:
#   python frood-cc-launcher.py [all|go|zen|nvidia|cc|status]
# See .claude/commands/frood-cc.md for the mode descriptions.
#
# Set-FroodModel / Set-FroodSubscription are kept (dot-sourced from $PROFILE)
# but only print the retirement message; they set no variables.

function Set-FroodModel {
    param([string]$Model = "unused")

    Write-Host "The old Frood LLM proxy setup is retired."
    Write-Host "Use:  python frood-cc-launcher.py [all|go|zen|nvidia|cc|status]"
    Write-Host "See:  .claude/commands/frood-cc.md"
}

function Set-FroodSubscription {
    Set-FroodModel "subscription"
}
