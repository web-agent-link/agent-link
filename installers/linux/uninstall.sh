#!/usr/bin/env bash
set -euo pipefail

HOST_NAME="dev.agentlink.host"
for DIR in \
  "$HOME/.config/google-chrome/NativeMessagingHosts" \
  "$HOME/.config/chromium/NativeMessagingHosts" \
  "$HOME/.config/microsoft-edge/NativeMessagingHosts" \
  "$HOME/.config/BraveSoftware/Brave-Browser/NativeMessagingHosts" \
  "$HOME/.mozilla/native-manifests"; do
  rm -f "$DIR/$HOST_NAME.json"
done

rm -rf "$HOME/.local/share/agentlink"
echo "Uninstalled AgentLink host and removed Linux browser manifests."
