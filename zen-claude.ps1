# zen-claude.ps1 — forwards to frood-cc-launcher.py in Zen mode.
# Usage: .\zen-claude.ps1 [args...]
#
# The old Zen proxy setup is retired; /gw now requires the gateway token via
# frood-cc-launcher.py. This wrapper only forwards arguments and exits with the
# launcher's code. No env vars are set here.
python "$PSScriptRoot\frood-cc-launcher.py" zen $args
exit $LASTEXITCODE
