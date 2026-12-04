@echo off
REM zen-claude.bat — forwards to frood-cc-launcher.py in Zen mode.
REM Usage: zen-claude [args...]
REM
REM The old Zen proxy setup is retired; /gw now requires the gateway token via
REM frood-cc-launcher.py. This script only forwards arguments and exits with its
REM code. No env vars are set here.
python "%~dp0frood-cc-launcher.py" zen %*
exit /b %ERRORLEVEL%
