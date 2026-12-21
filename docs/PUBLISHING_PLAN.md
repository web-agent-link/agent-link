# AgentLink — Publishing, GitHub, Store & Secure Distribution Plan

Step-by-step release plan to take AgentLink from a validated local monorepo to:
1. A clean, security-hardened **GitHub repository** with automated CI/CD
2. Polished **user & developer documentation**
3. Verified **npm packages** (`@web-agent-link/*`) with provenance
4. Published **browser extensions** (Chrome Web Store, Edge Add-ons, Firefox AMO)
5. **Signed, verifiable, zero-Node installers** available over HTTPS for Windows, macOS, and Linux

> **Parent Plan:** [PLAN.md](./PLAN.md)  
> **Separate consumer integration (post-launch):** [quant-terminal-integration.md](./quant-terminal-integration.md)

---

## Phase P1 — Naming, Legal Files & Pre-Publish Hygiene *(Completed & Verified)*

### Finalize Identity & Availability
- [x] Final npm scope & GitHub org locked: **`@web-agent-link/*`** matching **`https://github.com/web-agent-link/agent-link`**.
  - Packages: `@web-agent-link/protocol`, `@web-agent-link/core-engine`, `@web-agent-link/client`, `@web-agent-link/native-host` *(+ `core-wasm` once `.wasm` is built)*.
- [x] Replaced `YOUR_GITHUB_ORG` / `YOUR_DOMAIN` placeholders with `https://github.com/web-agent-link/agent-link` (no custom domain needed — GitHub hosts repo, Privacy Policy, Security Advisories, and Releases for free).
- [x] Updated release URL in `packages/extension/src/popup/popup.ts` to `https://github.com/web-agent-link/agent-link/releases/latest`.
- [x] Set Firefox Gecko ID to `agentlink@web-agent-link.github.io` in `packages/extension/scripts/build.mjs`, `register-dev.ts`, and `installers/`.

### Required Open-Source & Store Compliance Files
- [x] `LICENSE` (MIT).
- [x] `PRIVACY.md` (zero telemetry, zero remote relay, local storage breakdown, deletion instructions, GitHub contact link).
- [x] `SECURITY.md` (supported versions, GitHub Private Vulnerability Reporting, 72h SLA, architecture highlights).
- [x] `CONTRIBUTING.md` (prerequisites, `npm run validate`, `cargo test`, security/no-Node/no-`innerHTML` rules).
- [x] `CHANGELOG.md` (Keep a Changelog format, `0.1.0` draft).
- [x] `CODE_OF_CONDUCT.md` (Contributor Covenant summary, GitHub contact link).

### Repository Hygiene Check
- [x] Verified `.gitignore` excludes `node_modules/`, `dist/`, `dist-test/`, `target/`, `pkg/`, `*.log`, `*.blob`, `*.exe`, `*.pkg`, `*.dmg`, `*.pfx`, `*.p12`, `*.pem`, `*.key`, `.env*`, and `.agentlink/`.
- [x] Scanned repo for personal paths (`C:\Users\jomin`) and real secrets — zero real leaks found (only intentional regex patterns and synthetic test fixtures).
- [x] Updated every `package.json` with `license`, `description`, `repository`, `homepage`, `bugs`, `keywords`, `publishConfig.access: "public"`, `"private": true` on `extension`, and strict `"files"` allowlists excluding compiled tests.

**Gate P1:** [x] `npm pack --dry-run` verified across all 4 publishable packages (`protocol` `8.0 kB`, `core-engine` `13.4 kB`, `client` `12.3 kB`, `native-host` `38.8 kB` — zero test/secret/temp files).

---

## Phase P2 — Documentation & Developer Experience *(Completed & Verified)*

### Root & Package Docs
- [x] Root `README.md` (architecture diagram, For Users vs. For Web App Developers, zero-install fallback, security summary, package map, dev commands).
- [x] Per-package `README.md` (included inside `npm pack` tarballs & displayed on npmjs.com):
  - [x] `packages/protocol/README.md`
  - [x] `packages/core-engine/README.md`
  - [x] `packages/client/README.md`
  - [x] `packages/native-host/README.md`
  - [x] `packages/core-wasm/README.md`

### Guides
- [x] `docs/INTEGRATION.md` (detect states, streaming + `AbortController`, authoring `SKILL.md` bundles, `${env:VAR}` MCP best practices, zero-install fallbacks).
- [x] `docs/TROUBLESHOOTING.md` (`--doctor`, rotating log path, error table, clean uninstall on Windows/macOS/Linux, Safari note).
- [x] `docs/SECURITY_MODEL.md` (public threat model covering every enforced trust boundary).
- [ ] *(Optional)* Host a lightweight static docs site via **GitHub Pages** (GitHub `blob/main/PRIVACY.md` works directly for store listings in the meantime).

**Gate P2:** [x] All **48 / 48** relative markdown links validated (`0` broken) and all 4 publishable `@web-agent-link/*` tarballs verified to include `README.md`.

---

## Phase P3 — GitHub Repository, CI & Security Hardening *(Local Workflows & Git Init Complete; Remote Push & GitHub Settings Left for Owner)*

### Initialize & Push Repository
- [x] Ran `git init -b main` and verified clean `git status` (`0` ignored/build artifacts tracked).
- [ ] Set your preferred commit email (avoid work email on public repos), create `https://github.com/web-agent-link/agent-link`, commit, and push `main`.
- [ ] Configure **branch protection** on `main`:
  - Require pull requests + at least 1 review (when collaborating).
  - Require all CI status checks to pass before merging.
  - Block force pushes and branch deletions.

### Automated CI Workflow (`.github/workflows/ci.yml`)
- [x] Created 3-OS matrix (`ubuntu-latest`, `windows-latest`, `macos-latest`): `npm ci`, `npm run validate`, `bundle:standalone`, standalone `--doctor --json`, and `cargo test`.
- [x] Created `security` job running `npm audit --audit-level=high` (verified `0 vulnerabilities` locally) and PR `dependency-review-action`.
- [x] Created `.github/workflows/codeql.yml` (JS/TS + Rust), `.github/workflows/release.yml` (extension zips + Mozilla source zip + `SHA256SUMS.txt` + Build Provenance Attestation + gated npm OIDC publish), `.github/workflows/cli-compat.yml` (monthly cron), `.github/dependabot.yml`, and `.github/pull_request_template.md`.
- [ ] *(Optional before public release)* Pin GitHub Actions tags (`@v4`/`@v3`/`@v2`) to exact commit SHAs.

### GitHub Security Settings *(Enable in GitHub UI After Push)*
- [ ] Enable **Secret Scanning** + **Push Protection**.
- [ ] Enable **Dependabot** alerts & weekly version updates (config file already added).
- [ ] Enable **CodeQL** code scanning (workflow already added).
- [ ] Enable **Private Vulnerability Reporting** (pairs with `SECURITY.md`).

### Versioning Workflow
- [ ] Tag SemVer releases (`v0.1.0`, `v0.1.1`, `v0.2.0`) aligned across packages; bump `PROTOCOL_VERSION` for any breaking wire change.

**Gate P3:** [x] All 5 workflow YAML files pass `yaml.safe_load`, `npm audit --audit-level=high` reports `0 vulnerabilities`, and local git repo is clean. *(Remote 3-OS CI run pending your push to GitHub.)*

---

## Phase P4 — Publish npm Packages Securely (`@web-agent-link/*`) *(Local Pre-Publish Checks Passed; Registry Publish Ready)*

### Best-Practice Auth (No Long-Lived Secrets)
- [ ] Use **npm Trusted Publishing (OIDC)** from GitHub Actions instead of storing a long-lived `NPM_TOKEN` *(workflow already configured in `.github/workflows/release.yml`, gated behind `vars.ENABLE_NPM_PUBLISH == 'true'`)*.
- [ ] Publish with **`--provenance`** so every npm tarball links cryptographically back to its exact GitHub commit & build workflow.
- [ ] Confirm **2FA** is enabled on your npm account (`web-agent-link` org).

### Publish Order (Strict Dependency Graph)
1. `@web-agent-link/protocol`
2. `@web-agent-link/core-engine`
3. `@web-agent-link/core-wasm` *(optional until `wasm-pack` build is enabled in CI)*
4. `@web-agent-link/client`
5. `@web-agent-link/native-host` *(developer convenience / optional)*

### Pre-Publish Verification
- [x] Confirmed `npm pack --dry-run` for all 4 publishable packages contains **zero** tests, secrets, or temp files (includes `README.md` + `dist/src` + types).
- [x] Confirmed `exports`, `main`, `types`, `bin`, and `"sideEffects": false` (on `protocol`, `core-engine`, `client`).
- [x] **Isolated tarball install check passed:** installed all 4 `.tgz` files into a clean temp folder outside the repo, verified ESM imports (`protocol`, `core-engine`, `client`, `native-host`), ZIP builder, and `npx agentlink-host --doctor --json`.
- [ ] After publishing to npmjs.com, run a clean install check from the live registry (`npm install @web-agent-link/client`) and confirm the **Provenance Verified** badge.

**Gate P4:** [x] All local tarball/export/install checks passed. *(Ready for your first `npm login` + publish or OIDC setup.)*

---

## Phase P5 — Build, Sign, Attest & Host Secure Installers

### Automated Release Pipeline (`.github/workflows/release.yml`, triggered by `v*` tag)
1. **Compile `core-wasm`** *(once enabled)* with `wasm-pack` (`pkg/web` + `pkg/node`).
2. **Bundle standalone native host** (`agentlink-host.cjs`) and inject into **Node 22 SEA** native binaries for:
   - Windows (`x64`, `arm64`) → `agentlink-host.exe`
   - macOS (`arm64`, `x64`, or universal binary) → `agentlink-host`
   - Linux (`x64`, `arm64`) → `agentlink-host`
3. **Inject final production Extension IDs** from GitHub repository variables (`PROD_CHROME_EXT_ID`, `PROD_EDGE_EXT_ID`, `PROD_FIREFOX_EXT_ID`) into installer manifest templates — never hardcode secrets or dev IDs.
4. **Code Sign & Notarize (eliminates OS security warnings):**
   - **Windows:** Authenticode-sign `agentlink-host.exe` AND `AgentLink-Setup-x64.exe` (via **Azure Trusted Signing** or OV/EV code-signing cert with RFC 3161 timestamp server so signatures outlive cert expiry).
   - **macOS:** `codesign --force --options runtime --timestamp --sign "Developer ID Application: ..."` → package `.pkg` / `.dmg` → `xcrun notarytool submit --wait` → `xcrun stapler staple`.
   - **Linux:** GPG/Sigstore sign tarball / `.deb`.
5. **Checksums, Provenance & SBOM (Supply-Chain Trust):**
   - Generate `SHA256SUMS.txt` for every downloadable binary/installer/archive.
   - Generate **GitHub Build Provenance Attestation** (`actions/attest-build-provenance`) so users/enterprises can run `gh attestation verify <file>`.
   - Attach **SBOM** (CycloneDX / SPDX JSON) to the GitHub Release.
6. **Immutable HTTPS Hosting:**
   - Upload all signed installers, `SHA256SUMS.txt`, signatures, and SBOM to **GitHub Releases** (immutable tag URLs over HTTPS).
   - Keep `https://github.com/<org>/<repo>/releases/latest` as the canonical download endpoint referenced by docs and the extension popup CTA.
   - Show the SHA-256 hash + verification commands right on the download page/README:
     - Windows PowerShell: `Get-FileHash AgentLink-Setup-x64.exe -Algorithm SHA256`
     - macOS / Linux: `shasum -a 256 <file>` / `sha256sum <file>`
     - GitHub Attestation: `gh attestation verify <file> --owner <org>`

### Optional Developer Channels (Secondary)
- [ ] Publish `winget` package manifest (points to signed GitHub Release URL + SHA-256).
- [ ] Publish Homebrew tap cask (`brew install --cask <org>/tap/agentlink`).
- [ ] Optional `npx @web-agent-link/setup` dev-only wrapper.

### Clean-VM Release Gate (Non-Technical User Test)
- [ ] **Fresh Windows 11 VM (no Node.js, no dev tools):** download installer → double-click → confirm **no SmartScreen "Unknown publisher" warning**, no admin prompt, no terminal, extension turns green, uninstall cleans `%LOCALAPPDATA%\AgentLink\` & all `HKCU` registry keys.
- [ ] **Fresh macOS VM (no Node.js):** download `.pkg`/`.dmg` → confirm **no Gatekeeper block**, extension turns green, uninstall removes binary & manifests cleanly.
- [ ] **Linux test:** run `install.sh` → extension connects → `uninstall.sh` cleans up completely.

**Gate P5:** Signed installers live on GitHub Release with verified `SHA256SUMS.txt`, provenance attestations, and passing clean-VM installs.

---

## Phase P6 — Publish Browser Extensions to Stores

*(Note: Build Chrome + Edge zip once from `dist/chrome/` and Firefox zip from `dist/firefox/`. You will get the **final production extension IDs** on initial draft submission — paste them into GitHub repo variables and re-run Phase P5 installer build once so `allowed_origins` match 100%!)*

### 1. Chrome Web Store
- [ ] Register Chrome Web Store Developer account (one-time \$5 fee, verify email & developer identity).
- [ ] Prepare store assets:
  - `128×128` icon (PNG, clean brand mark)
  - 2–5 screenshots (`1280×800`) showing: Status/Agents popup, Review Skill card, Review MCP card, Consent prompt
  - Small promo tile (`440×280`)
- [ ] Upload zipped `packages/extension/dist/chrome/`.
- [ ] Fill out **Privacy Practices** tab using [STORE_LISTING.md](../packages/extension/STORE_LISTING.md) + link hosted `PRIVACY.md`.
- [ ] Add concise **Reviewer Instructions** (explain zero-daemon Native Messaging, minimal permissions, default-deny origin approval, include short demo video if requested).
- [ ] Record the assigned **32-char Production Extension ID** → update `PROD_CHROME_EXT_ID` & rebuild installers!

### 2. Microsoft Edge Add-ons
- [ ] Register Microsoft Partner Center developer account (free).
- [ ] Upload the same `dist/chrome/` zip (note: Edge assigns its own store ID unless configured — **add `PROD_EDGE_EXT_ID` to `allowed_origins` alongside Chrome's ID!**).
- [ ] Fill in privacy policy URL + reviewer notes from `STORE_LISTING.md`.

### 3. Firefox Add-ons (AMO)
- [ ] Register Mozilla AMO account (free).
- [ ] Upload `packages/extension/dist/firefox/` zip.
- [ ] **Required by Mozilla for bundled JS:** upload a clean source-code zip (no `node_modules/` / `dist/`) plus exact reproducible build instructions (`npm ci && npm run build -w @web-agent-link/protocol && npm run build -w @web-agent-link/core-engine && npm run build -w @web-agent-link/extension`).
- [ ] Confirm `browser_specific_settings.gecko.id` matches `PROD_FIREFOX_EXT_ID` in `allowed_extensions`.

### 4. Safari *(Optional Follow-On)*
- [ ] Wrap `dist/chrome/` + signed `agentlink-host` inside a signed macOS Xcode Safari Web Extension app container with matching entitlements; submit to Mac App Store or distribute via notarized DMG.

### Store Security & Rollout Best Practices
- [ ] Start with **Unlisted / Limited rollout** (or beta listing) for your first install test before flipping to Public.
- [ ] Store **exact same extension ID / key** safely (never lose upload signing identity!).
- [ ] Never introduce remote-hosted JS or broaden permissions unnecessarily (keeps review fast & avoids user warnings).

**Gate P6:** Extension live on Chrome Web Store, Edge Add-ons, and Firefox AMO; `allowed_origins` / `allowed_extensions` in published installers match every store ID; fresh end-to-end install (Store → Download Helper CTA → Connect → Chat + Skill + MCP) succeeds!

---

## Phase P7 — Post-Publish Operations & Maintenance

- [ ] **Smoke-test release checklist** after every version bump: install from store → install helper → approve test site → stream chat → sync session skill → attach HTTP MCP → verify blocked `stdio` → remove → uninstall.
- [ ] **Monthly CLI compatibility CI job** (scheduled cron workflow) checking `--version` / `--help` / parser fixtures against latest `claude`, `codex`, `copilot`, `gemini`, and `opencode` releases so flag changes get caught early.
- [ ] **Security hotfix & rollback runbook:**
  - Critical bug in npm package: publish patch immediately + `npm deprecate` broken version.
  - Critical bug in installer: mark GitHub Release as pre-release/withdrawn, publish signed patch tag, update `latest`.
  - Critical bug in extension: submit expedited store patch (keep version monotonic).
- [ ] **Vulnerability disclosure:** triage GitHub Private Security Advisories within 72h; credit reporters if desired.

---

## Recommended Launch Execution Order (At a Glance)

```mermaid
flowchart LR
    P1["P1: Name, License,\nPRIVACY/SECURITY,\nHygiene"] --> P2["P2: READMEs,\nIntegration & Docs"]
    P2 --> P3["P3: GitHub Repo,\nCI Matrix, CodeQL,\nDependabot"]
    P3 --> P4["P4: npm Publish\n(OIDC + Provenance)"]
    P3 --> P6Draft["P6a: Create Store Drafts\n(capture Prod Ext IDs)"]
    P6Draft --> P5["P5: Sign, Attest & Host\nInstallers on GitHub Releases\n(with Prod Ext IDs)"]
    P5 --> P6Live["P6b: Publish Extensions\nPublicly (Chrome/Edge/AMO)"]
    P6Live --> P7["P7: Post-Launch\nMonitoring & Hotfix SLA"]
```

*(Key sequencing tip: **Create the store drafts before building final signed installers** so you know the exact production Chrome, Edge, and Firefox extension IDs to bake into `allowed_origins` / `allowed_extensions` on the very first signed release!)*
