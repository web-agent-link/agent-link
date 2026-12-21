# AgentLink Installers & Standalone Packaging

All installers are **per-user** (zero admin password, zero background service/daemon, auto-exits when idle) and register `dev.agentlink.host` for **Chrome, Edge, Brave, and Firefox**.

## 1. Bundle Single-File Host (No external runtime deps)
```bash
npm run bundle:standalone -w @web-agent-link/native-host
# Produces packages/native-host/dist/standalone/agentlink-host.cjs
```

## 2. Build Self-Contained Native Executable (Node 22 SEA — Zero Node.js Needed on User PC)
```bash
cd installers/windows
node --experimental-sea-config sea-config.json
cp "$(node -p process.execPath)" agentlink-host.exe
# Remove existing signature on Windows/macOS before injecting blob (signtool / codesign)
npx postject agentlink-host.exe NODE_SEA_BLOB agentlink-host.blob \
  --sentinel-fuse NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2
```

## 3. Build Per-User Installers
- **Windows:** Open `installers/windows/agentlink.iss` in **Inno Setup** (after replacing `REPLACE_WITH_PROD_EXT_ID`), compile `AgentLink-Setup-x64.exe`, and **Authenticode sign** with `signtool.exe`.
- **macOS:** Run `installers/macos/install.sh` (or wrap in `.pkg` with `pkgbuild`), **sign** with `codesign --options runtime`, and **notarize** with `xcrun notarytool`.
- **Linux:** Distribute `installers/linux/install.sh` + `uninstall.sh` (or wrap in `.deb`/AppImage).

## 4. Optional Developer Shortcuts (Secondary)
- `npx @web-agent-link/setup` *(publish package once released)*
- `winget` manifest / Homebrew tap formula pointing to signed GitHub Release assets.

## 5. Production Pre-Flight Checklist
- [x] Replace `REPLACE_WITH_PROD_EXT_ID` with the final Chrome Web Store extension ID (`dhabblidbcpkkodgmccbhgbfgnclpemd`). *(Also add Edge Add-ons ID later if Edge assigns a distinct ID.)*
- [ ] Code-sign Windows binary & installer (eliminates SmartScreen warning).
- [ ] Sign & notarize macOS binary & `.pkg`/`.dmg` (eliminates Gatekeeper block).
- [ ] Verify clean-VM install on Windows and macOS with **no Node.js installed**.
