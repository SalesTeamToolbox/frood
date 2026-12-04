# frood-cc-launcher.ps1 — forwards to frood-cc-launcher.py.
# Usage: .\frood-cc-launcher.ps1 [mode]  (all|go|zen|nvidia|cc|status|handover)
#
# All mode handling, env vars and the gateway token live in the Python
# launcher; this PowerShell wrapper only forwards arguments and the exit code.
# No ValidateSet, no env vars, no token handling here.
python "$PSScriptRoot\frood-cc-launcher.py" @args
exit $LASTEXITCODE
