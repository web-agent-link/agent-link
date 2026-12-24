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

## 5. Free Open-Source Windows Code Signing (SignPath Foundation)
[`.github/workflows/release.yml`](../.github/workflows/release.yml) is pre-wired for **SignPath Foundation** (`signpath/github-action-submit-signing-request@v3`) behind `vars.ENABLE_SIGNPATH == 'true'` so unsigned draft builds continue working until approved.

1. Apply for a free open-source certificate at [signpath.org](https://signpath.org/) referencing `https://github.com/web-agent-link/agent-link` (MIT license, built on public GitHub Actions).
2. In your SignPath project, configure:
   - **Signing policy slug:** `release-signing` (or override via `SIGNPATH_POLICY_SLUG`).
   - **Artifact configuration slugs:** `agentlink-host-exe` (matches `agentlink-host.exe`) and `agentlink-setup-exe` (matches `AgentLink-Setup-x64.exe`).
3. Add these under GitHub **Settings → Secrets and variables → Actions**:
   - **Secret:** `SIGNPATH_API_TOKEN`
   - **Variables:** `ENABLE_SIGNPATH=true`, `SIGNPATH_ORGANIZATION_ID=<org-uuid>`, and optionally `SIGNPATH_PROJECT_SLUG` (default `agent-link`) / `SIGNPATH_POLICY_SLUG` (default `release-signing`).
4. Push a `v*` tag — CI strips Node's upstream signature (`signtool remove /s`), injects the SEA blob, signs & verifies `agentlink-host.exe` first, builds `AgentLink-Setup-x64.exe` with the signed host, signs & verifies the installer, then computes `SHA256SUMS.txt` and GitHub Build Provenance attestations.

## 6. Production Pre-Flight Checklist
- [x] Replace `REPLACE_WITH_PROD_EXT_ID` with the final Chrome Web Store extension ID (`dhabblidbcpkkodgmccbhgbfgnclpemd`). *(Also add Edge Add-ons ID later if Edge assigns a distinct ID.)*
- [ ] Apply & enable SignPath Foundation Windows signing (`ENABLE_SIGNPATH=true`) — eliminates SmartScreen "Unknown publisher" warning once reputation builds.
- [ ] Sign & notarize macOS binary & `.pkg`/`.dmg` (eliminates Gatekeeper block).
- [ ] Verify clean-VM install on Windows and macOS with **no Node.js installed**.
