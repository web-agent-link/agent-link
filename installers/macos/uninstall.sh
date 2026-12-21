#!/usr/bin/env bash
set -euo pipefail

HOST_NAME="dev.agentlink.host"
INSTALL_DIR="$HOME/Library/Application Support/AgentLink"

for DIR in \
  "$HOME/Library/Application Support/Google/Chrome/NativeMessagingHosts" \
  "$HOME/Library/Application Support/Microsoft Edge/NativeMessagingHosts" \
  "$HOME/Library/Application Support/BraveSoftware/Brave-Browser/NativeMessagingHosts" \
  "$HOME/Library/Application Support/Mozilla/NativeMessagingHosts"; do
  rm -f "$DIR/$HOST_NAME.json"
done

rm -rf "$INSTALL_DIR"
echo "Uninstalled AgentLink host and removed browser manifests."
