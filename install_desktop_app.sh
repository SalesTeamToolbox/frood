#!/bin/bash
# Frood Desktop App Installer
# Installs the system tray app for managing the Frood gateway.
#
# Renders frood-desktop.desktop (a template carrying the @FROOD_ROOT@
# placeholder) into ~/.local/share/applications and ~/.config/autostart, and
# writes a systemd user unit that holds NO API keys. frood.py copies any keys
# missing from .env at startup (mode 0600, never overwrites); the tray app
# never reads or writes API keys. The XDG autostart entry is the one
# autostart mechanism; the unit is written but not enabled.
set -euo pipefail

FROOD_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TEMPLATE="$FROOD_ROOT/frood-desktop.desktop"
APP_FILE="$FROOD_ROOT/frood_desktop.py"

log() { printf '[Frood Desktop] %s\n' "$*"; }
warn() { printf '[WARN] %s\n' "$*" >&2; }
err() { printf '[ERROR] %s\n' "$*" >&2; }

check_deps() {
    log "Checking dependencies..."
    if ! command -v python3 >/dev/null 2>&1; then
        err "python3 not found"; exit 1
    fi
    if ! python3 -c "import pystray" >/dev/null 2>&1; then
        warn "pystray not installed; the tray app will print a message and exit until it is available"
        warn "  pip install --user pystray pillow"
    fi
}

# Render the @FROOD_ROOT@ placeholder in the template into the target file.
render_desktop() {
    local target="$1"
    sed "s#@FROOD_ROOT@#$FROOD_ROOT#g" "$TEMPLATE" > "$target"
}

install_desktop_entry() {
    log "Installing desktop entry..."
    local dir="$HOME/.local/share/applications"
    mkdir -p "$dir"
    render_desktop "$dir/frood-desktop.desktop"
    log "Desktop entry installed to $dir/frood-desktop.desktop"
    if command -v update-desktop-database >/dev/null 2>&1; then
        update-desktop-database "$dir" 2>/dev/null || true
    fi
}

install_autostart() {
    log "Setting up XDG autostart (the one autostart mechanism)..."
    local dir="$HOME/.config/autostart"
    mkdir -p "$dir"
    render_desktop "$dir/frood-desktop.desktop"
    log "Autostart configured at $dir/frood-desktop.desktop"
}

install_systemd_service() {
    log "Creating systemd user service (unit holds no API keys)..."
    local dir="$HOME/.config/systemd/user"
    mkdir -p "$dir"
    local unit="$dir/frood-desktop.service"
    sed "s#@FROOD_ROOT@#$FROOD_ROOT#g" > "$unit" <<'EOF'
[Unit]
Description=Frood Desktop Gateway Manager
After=graphical-session.target
Wants=graphical-session.target

[Service]
Type=simple
ExecStart=/usr/bin/env python3 @FROOD_ROOT@/frood_desktop.py
WorkingDirectory=@FROOD_ROOT@
Restart=on-failure
RestartSec=10
Environment=PYTHONPATH=@FROOD_ROOT@

[Install]
WantedBy=graphical-session.target
EOF
    # The unit holds no secrets, so 0644 is fine.
    chmod 0644 "$unit"
    log "Systemd unit written to $unit (not enabled; autostart is via XDG desktop entry)"
}

main() {
    log "Installing Frood Desktop App..."
    check_deps
    install_desktop_entry
    install_autostart
    install_systemd_service
    log "Installation complete!"
    log "  Start now:   systemctl --user start frood-desktop"
    log "  Or directly: python3 $APP_FILE"
    log "  Autostarts via: $HOME/.config/autostart/frood-desktop.desktop"
}

main "$@"
