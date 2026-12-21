#!/usr/bin/env bash
set -euo pipefail

# Per-user Linux Native Messaging host installer (no sudo, no background daemon).
HOST_NAME="dev.agentlink.host"
CHROME_EXT_ID="${AGENTLINK_EXT_ID:-dhabblidbcpkkodgmccbhgbfgnclpemd}"
FIREFOX_EXT_ID="${AGENTLINK_FIREFOX_EXT_ID:-agentlink@web-agent-link.github.io}"
INSTALL_DIR="$HOME/.local/share/agentlink"
BIN_PATH="$INSTALL_DIR/agentlink-host"

mkdir -p "$INSTALL_DIR"
cp "${1:-./agentlink-host}" "$BIN_PATH"
chmod 755 "$BIN_PATH"

CHROME_JSON=$(cat <<EOF
{
  "name": "$HOST_NAME",
  "description": "AgentLink on-demand local agent bridge",
  "path": "$BIN_PATH",
  "type": "stdio",
  "allowed_origins": ["chrome-extension://$CHROME_EXT_ID/"]
}
EOF
)

FIREFOX_JSON=$(cat <<EOF
{
  "name": "$HOST_NAME",
  "description": "AgentLink on-demand local agent bridge",
  "path": "$BIN_PATH",
  "type": "stdio",
  "allowed_extensions": ["$FIREFOX_EXT_ID"]
}
EOF
)

for DIR in \
  "$HOME/.config/google-chrome/NativeMessagingHosts" \
  "$HOME/.config/chromium/NativeMessagingHosts" \
  "$HOME/.config/microsoft-edge/NativeMessagingHosts" \
  "$HOME/.config/BraveSoftware/Brave-Browser/NativeMessagingHosts"; do
  mkdir -p "$DIR"
  printf '%s\n' "$CHROME_JSON" > "$DIR/$HOST_NAME.json"
done

FF_DIR="$HOME/.mozilla/native-manifests"
mkdir -p "$FF_DIR"
printf '%s\n' "$FIREFOX_JSON" > "$FF_DIR/$HOST_NAME.json"

echo "Installed AgentLink host at $BIN_PATH and registered Linux browser manifests."
