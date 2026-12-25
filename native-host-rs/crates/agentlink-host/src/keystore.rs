use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime};

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use agentlink_core::{decode_base64_strict, ErrorCode};
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
#[cfg(windows)]
use sha2::{Digest, Sha256};
use thiserror::Error;
use url::Url;
use zeroize::Zeroizing;

pub const DEK_BYTE_LENGTH: usize = 32;
pub const MAX_WRAPPED_KEY_BYTES: usize = 16 * 1024;
const KEYCHAIN_SERVICE: &str = "dev.agentlink.vault";
const KEYCHAIN_ACCOUNT: &str = "master-key-v1";
const LINUX_LOCK_RETRY_MS: u64 = 50;
const LINUX_LOCK_WAIT_MS: u64 = 10_000;
const LINUX_LOCK_STALE_MS: u64 = 60_000;

#[derive(Debug, Error)]
#[error("{message}")]
pub struct KeystoreError {
    pub code: ErrorCode,
    pub message: String,
}

impl KeystoreError {
    pub fn new(code: ErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

pub trait KeyProtector: Send + Sync {
    fn backend(&self) -> &'static str;
    fn available(&self) -> bool;
    fn protect(&self, bytes: &[u8], label: &str) -> Result<Vec<u8>, KeystoreError>;
    fn unprotect(&self, bytes: &[u8], label: &str) -> Result<Zeroizing<Vec<u8>>, KeystoreError>;
}

pub fn normalize_vault_origin(origin: &str) -> Option<String> {
    if origin.is_empty() {
        return None;
    }
    let parsed = Url::parse(origin).ok()?;
    let serialized = parsed.origin().ascii_serialization();
    if serialized == "null" {
        return None;
    }
    if parsed.scheme() == "https" {
        return Some(serialized);
    }
    if parsed.scheme() == "http"
        && matches!(parsed.host_str(), Some("localhost") | Some("127.0.0.1"))
    {
        return Some(serialized);
    }
    None
}

pub fn vault_label_for_origin(origin: &str) -> String {
    format!("agentlink:dek:{origin}")
}

pub fn decode_dek_base64(key_b64: &str) -> Result<Zeroizing<Vec<u8>>, KeystoreError> {
    if key_b64.is_empty() {
        return Err(KeystoreError::new(
            ErrorCode::InvalidRequest,
            "keyBase64 must be a non-empty string",
        ));
    }
    let bytes = Zeroizing::new(decode_base64_strict(key_b64).map_err(|_| {
        KeystoreError::new(
            ErrorCode::InvalidRequest,
            "keyBase64 is not valid strict base64",
        )
    })?);
    if bytes.len() != DEK_BYTE_LENGTH {
        return Err(KeystoreError::new(
            ErrorCode::InvalidRequest,
            format!("DEK must be exactly {DEK_BYTE_LENGTH} bytes"),
        ));
    }
    Ok(bytes)
}

pub fn decode_wrapped_key_base64(wrapped_b64: &str) -> Result<Vec<u8>, KeystoreError> {
    if wrapped_b64.is_empty() {
        return Err(KeystoreError::new(
            ErrorCode::InvalidRequest,
            "wrappedKeyBase64 must be a non-empty string",
        ));
    }
    let bytes = decode_base64_strict(wrapped_b64).map_err(|_| {
        KeystoreError::new(
            ErrorCode::InvalidRequest,
            "wrappedKeyBase64 is not valid strict base64",
        )
    })?;
    if bytes.is_empty() || bytes.len() > MAX_WRAPPED_KEY_BYTES {
        return Err(KeystoreError::new(
            ErrorCode::InvalidRequest,
            format!("wrappedKeyBase64 length out of range (1..{MAX_WRAPPED_KEY_BYTES} bytes)"),
        ));
    }
    Ok(bytes)
}

/// Envelope format: `[version=1] || iv[12] || tag[16] || ciphertext`, matching TS `keystore.ts`.
pub fn wrap_with_master_key(
    master_key: &[u8; DEK_BYTE_LENGTH],
    plaintext: &[u8],
    label: &str,
) -> Result<Vec<u8>, KeystoreError> {
    let cipher = Aes256Gcm::new_from_slice(master_key)
        .map_err(|_| KeystoreError::new(ErrorCode::ExecFailed, "Invalid master key length"))?;
    let mut iv = [0u8; 12];
    getrandom::getrandom(&mut iv)
        .map_err(|_| KeystoreError::new(ErrorCode::ExecFailed, "CSPRNG failure"))?;
    let aad = format!("agentlink-vault-v1\0{label}");
    let ct_and_tag = cipher
        .encrypt(
            Nonce::from_slice(&iv),
            Payload {
                msg: plaintext,
                aad: aad.as_bytes(),
            },
        )
        .map_err(|_| KeystoreError::new(ErrorCode::ExecFailed, "AES-256-GCM encrypt failed"))?;
    // aes-gcm outputs ciphertext || tag(16). Convert to version(1) || iv(12) || tag(16) || ciphertext.
    let split = ct_and_tag.len().saturating_sub(16);
    let (ciphertext, tag) = ct_and_tag.split_at(split);
    let mut out = Vec::with_capacity(1 + 12 + 16 + ciphertext.len());
    out.push(1);
    out.extend_from_slice(&iv);
    out.extend_from_slice(tag);
    out.extend_from_slice(ciphertext);
    Ok(out)
}

pub fn unwrap_with_master_key(
    master_key: &[u8; DEK_BYTE_LENGTH],
    blob: &[u8],
    label: &str,
) -> Result<Zeroizing<Vec<u8>>, KeystoreError> {
    if blob.len() < 1 + 12 + 16 + 1 || blob[0] != 1 {
        return Err(KeystoreError::new(
            ErrorCode::ExecFailed,
            "Invalid wrapped key envelope",
        ));
    }
    let iv = &blob[1..13];
    let tag = &blob[13..29];
    let ciphertext = &blob[29..];
    let mut ct_and_tag = Vec::with_capacity(ciphertext.len() + tag.len());
    ct_and_tag.extend_from_slice(ciphertext);
    ct_and_tag.extend_from_slice(tag);

    let cipher = Aes256Gcm::new_from_slice(master_key)
        .map_err(|_| KeystoreError::new(ErrorCode::ExecFailed, "Invalid master key length"))?;
    let aad = format!("agentlink-vault-v1\0{label}");
    let plaintext = cipher
        .decrypt(
            Nonce::from_slice(iv),
            Payload {
                msg: &ct_and_tag,
                aad: aad.as_bytes(),
            },
        )
        .map_err(|_| KeystoreError::new(ErrorCode::ExecFailed, "Failed to unwrap key"))?;
    Ok(Zeroizing::new(plaintext))
}

#[derive(Debug, Clone)]
pub struct CommandOutput {
    pub stdout: String,
    pub stderr: String,
}

#[derive(Debug, Clone)]
pub struct CommandFailure {
    pub code: Option<i32>,
    pub stderr: String,
    pub message: String,
}

pub trait CommandRunner: Send + Sync {
    fn run(&self, executable: &str, args: &[&str]) -> Result<CommandOutput, CommandFailure>;
    fn run_with_stdin(
        &self,
        executable: &str,
        args: &[&str],
        stdin_text: &str,
    ) -> Result<CommandOutput, CommandFailure>;
}

pub struct SystemCommandRunner;

impl CommandRunner for SystemCommandRunner {
    fn run(&self, executable: &str, args: &[&str]) -> Result<CommandOutput, CommandFailure> {
        let out = Command::new(executable)
            .args(args)
            .output()
            .map_err(|e| CommandFailure {
                code: None,
                stderr: String::new(),
                message: e.to_string(),
            })?;
        let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        if !out.status.success() {
            return Err(CommandFailure {
                code: out.status.code(),
                stderr,
                message: format!("exit code {:?}", out.status.code()),
            });
        }
        Ok(CommandOutput { stdout, stderr })
    }

    fn run_with_stdin(
        &self,
        executable: &str,
        args: &[&str],
        stdin_text: &str,
    ) -> Result<CommandOutput, CommandFailure> {
        let mut child = Command::new(executable)
            .args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| CommandFailure {
                code: None,
                stderr: String::new(),
                message: e.to_string(),
            })?;
        if let Some(mut stdin) = child.stdin.take() {
            // Ignore EPIPE if child exits before consuming stdin.
            let _ = stdin.write_all(stdin_text.as_bytes());
        }
        let out = child.wait_with_output().map_err(|e| CommandFailure {
            code: None,
            stderr: String::new(),
            message: e.to_string(),
        })?;
        let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        if !out.status.success() {
            return Err(CommandFailure {
                code: out.status.code(),
                stderr,
                message: format!("exit code {:?}", out.status.code()),
            });
        }
        Ok(CommandOutput { stdout, stderr })
    }
}

fn truncate_diag(text: &str) -> String {
    let collapsed = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.len() > 256 {
        format!("{}...", &collapsed[..253])
    } else {
        collapsed
    }
}

fn format_failure(prefix: &str, err: &CommandFailure) -> String {
    if !err.stderr.trim().is_empty() {
        format!("{prefix}: {}", truncate_diag(&err.stderr))
    } else if let Some(code) = err.code {
        format!("{prefix}: exit code {code}")
    } else if !err.message.trim().is_empty() {
        format!("{prefix}: {}", truncate_diag(&err.message))
    } else {
        format!("{prefix}: unknown error")
    }
}

fn decode_strict_non_empty_b64(
    value: &str,
    context: &str,
) -> Result<Zeroizing<Vec<u8>>, KeystoreError> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Err(KeystoreError::new(
            ErrorCode::ExecFailed,
            format!("{context} returned empty output"),
        ));
    }
    let bytes = Zeroizing::new(decode_base64_strict(trimmed).map_err(|_| {
        KeystoreError::new(
            ErrorCode::ExecFailed,
            format!("{context} returned invalid base64"),
        )
    })?);
    if bytes.is_empty() {
        return Err(KeystoreError::new(
            ErrorCode::ExecFailed,
            format!("{context} returned empty output"),
        ));
    }
    Ok(bytes)
}

fn is_executable_file(candidate: &Path) -> bool {
    let Ok(meta) = fs::metadata(candidate) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

pub fn command_exists_on_path_no_spawn(executable: &str, path_env: &str) -> bool {
    let p = Path::new(executable);
    if p.is_absolute() {
        return is_executable_file(p);
    }
    for dir in std::env::split_paths(path_env) {
        if dir.as_os_str().is_empty() {
            continue;
        }
        if is_executable_file(&dir.join(executable)) {
            return true;
        }
    }
    false
}

pub fn has_linux_session_bus(dbus_addr: Option<&str>, xdg_runtime_dir: Option<&str>) -> bool {
    if dbus_addr.is_some_and(|s| !s.trim().is_empty()) {
        return true;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::FileTypeExt;
        if let Some(dir) = xdg_runtime_dir.map(str::trim).filter(|s| !s.is_empty()) {
            if let Ok(meta) = fs::metadata(Path::new(dir).join("bus")) {
                return meta.file_type().is_socket();
            }
        }
    }
    let _ = xdg_runtime_dir;
    false
}

fn default_linux_lock_path() -> PathBuf {
    let mut base = std::env::temp_dir();
    if let Ok(runtime_dir) = std::env::var("XDG_RUNTIME_DIR") {
        let p = PathBuf::from(runtime_dir);
        if p.is_dir() {
            base = p;
        }
    }
    base.join("agentlink-vault-master-key.lock")
}

fn with_exclusive_file_lock<T, F>(lock_path: &Path, f: F) -> Result<T, KeystoreError>
where
    F: FnOnce() -> Result<T, KeystoreError>,
{
    let deadline = Instant::now() + Duration::from_millis(LINUX_LOCK_WAIT_MS);
    let mut file = loop {
        let mut opts = OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        match opts.open(lock_path) {
            Ok(f) => break f,
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {
                if let Ok(meta) = fs::metadata(lock_path) {
                    if let Ok(mtime) = meta.modified() {
                        if SystemTime::now()
                            .duration_since(mtime)
                            .map(|d| d.as_millis() as u64 > LINUX_LOCK_STALE_MS)
                            .unwrap_or(false)
                        {
                            let _ = fs::remove_file(lock_path);
                            continue;
                        }
                    }
                }
                if Instant::now() >= deadline {
                    return Err(KeystoreError::new(
                        ErrorCode::KeystoreUnavailable,
                        "Timed out waiting for Linux Secret Service key lock",
                    ));
                }
                std::thread::sleep(Duration::from_millis(LINUX_LOCK_RETRY_MS));
            }
            Err(_) => {
                return Err(KeystoreError::new(
                    ErrorCode::KeystoreUnavailable,
                    "Unable to acquire Linux Secret Service key lock",
                ));
            }
        }
    };

    let _ = writeln!(file, "{}", std::process::id());
    drop(file);
    let res = f();
    let _ = fs::remove_file(lock_path);
    res
}

/// Native Windows DPAPI protector via Win32 `CryptProtectData` / `CryptUnprotectData`.
/// Zero subprocess spawn, <1 ms latency, works under WDAC Constrained Language Mode.
#[cfg(windows)]
pub struct WindowsDpapiProtector;

#[cfg(windows)]
impl WindowsDpapiProtector {
    fn run_dpapi(
        mode: bool,
        data: &[u8],
        label: &str,
    ) -> Result<Zeroizing<Vec<u8>>, KeystoreError> {
        use windows_sys::Win32::Foundation::LocalFree;
        use windows_sys::Win32::Security::Cryptography::{
            CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
        };

        let mut entropy = Sha256::digest(label.as_bytes());
        let mut data_copy = Zeroizing::new(data.to_vec());
        let in_blob = CRYPT_INTEGER_BLOB {
            cbData: u32::try_from(data_copy.len()).map_err(|_| {
                KeystoreError::new(ErrorCode::InvalidRequest, "DPAPI input exceeds u32")
            })?,
            pbData: data_copy.as_mut_ptr(),
        };
        let entropy_blob = CRYPT_INTEGER_BLOB {
            cbData: entropy.len() as u32,
            pbData: entropy.as_mut_ptr(),
        };
        let mut out_blob = CRYPT_INTEGER_BLOB {
            cbData: 0,
            pbData: std::ptr::null_mut(),
        };

        let ok = unsafe {
            if mode {
                CryptProtectData(
                    &in_blob,
                    std::ptr::null(),
                    &entropy_blob,
                    std::ptr::null_mut(),
                    std::ptr::null(),
                    CRYPTPROTECT_UI_FORBIDDEN,
                    &mut out_blob,
                )
            } else {
                CryptUnprotectData(
                    &in_blob,
                    std::ptr::null_mut(),
                    &entropy_blob,
                    std::ptr::null_mut(),
                    std::ptr::null(),
                    CRYPTPROTECT_UI_FORBIDDEN,
                    &mut out_blob,
                )
            }
        };

        if ok == 0 || out_blob.pbData.is_null() {
            return Err(KeystoreError::new(
                ErrorCode::ExecFailed,
                format!(
                    "DPAPI {} failed",
                    if mode { "protect" } else { "unprotect" }
                ),
            ));
        }

        let result = unsafe {
            let slice = std::slice::from_raw_parts(out_blob.pbData, out_blob.cbData as usize);
            let vec = Zeroizing::new(slice.to_vec());
            LocalFree(out_blob.pbData as _);
            vec
        };
        Ok(result)
    }
}

#[cfg(windows)]
impl KeyProtector for WindowsDpapiProtector {
    fn backend(&self) -> &'static str {
        "windows-dpapi"
    }

    fn available(&self) -> bool {
        true
    }

    fn protect(&self, bytes: &[u8], label: &str) -> Result<Vec<u8>, KeystoreError> {
        Self::run_dpapi(true, bytes, label).map(|z| z.to_vec())
    }

    fn unprotect(&self, bytes: &[u8], label: &str) -> Result<Zeroizing<Vec<u8>>, KeystoreError> {
        Self::run_dpapi(false, bytes, label)
    }
}

fn is_macos_not_found(err: &CommandFailure) -> bool {
    err.code == Some(44)
        || err.stderr.to_lowercase().contains("could not be found")
        || err.stderr.contains("-25300")
}

fn is_macos_duplicate(stderr_or_err: &str, code: Option<i32>) -> bool {
    let lower = stderr_or_err.to_lowercase();
    code == Some(45)
        || lower.contains("already exists")
        || lower.contains("duplicate item")
        || stderr_or_err.contains("-25299")
}

pub struct MacOsKeychainProtector<R: CommandRunner = SystemCommandRunner> {
    runner: R,
    cached_root: Mutex<Option<Zeroizing<[u8; DEK_BYTE_LENGTH]>>>,
}

impl<R: CommandRunner> MacOsKeychainProtector<R> {
    pub fn new(runner: R) -> Self {
        Self {
            runner,
            cached_root: Mutex::new(None),
        }
    }

    fn find_master_key(&self) -> Result<Option<Zeroizing<[u8; DEK_BYTE_LENGTH]>>, KeystoreError> {
        match self.runner.run(
            "/usr/bin/security",
            &[
                "find-generic-password",
                "-s",
                KEYCHAIN_SERVICE,
                "-a",
                KEYCHAIN_ACCOUNT,
                "-w",
            ],
        ) {
            Ok(out) => {
                let bytes = decode_strict_non_empty_b64(&out.stdout, "macOS Keychain master key")?;
                let arr: [u8; DEK_BYTE_LENGTH] = bytes.as_slice().try_into().map_err(|_| {
                    KeystoreError::new(
                        ErrorCode::ExecFailed,
                        "Stored Keychain master key has invalid length",
                    )
                })?;
                Ok(Some(Zeroizing::new(arr)))
            }
            Err(err) => {
                if is_macos_not_found(&err) {
                    Ok(None)
                } else {
                    Err(KeystoreError::new(
                        ErrorCode::KeystoreUnavailable,
                        format_failure("Unable to read master key from macOS Keychain", &err),
                    ))
                }
            }
        }
    }

    fn get_or_create_master_key(
        &self,
        create_if_missing: bool,
    ) -> Result<Zeroizing<[u8; DEK_BYTE_LENGTH]>, KeystoreError> {
        let mut cache = self
            .cached_root
            .lock()
            .map_err(|_| KeystoreError::new(ErrorCode::ExecFailed, "Keystore mutex poisoned"))?;
        if let Some(existing) = cache.as_ref() {
            return Ok(existing.clone());
        }

        if let Some(existing) = self.find_master_key()? {
            *cache = Some(existing.clone());
            return Ok(existing);
        }
        if !create_if_missing {
            return Err(KeystoreError::new(
                ErrorCode::KeystoreUnavailable,
                "macOS Keychain master key not found (not initialized yet)",
            ));
        }

        let mut raw = Zeroizing::new([0u8; DEK_BYTE_LENGTH]);
        getrandom::getrandom(raw.as_mut())
            .map_err(|_| KeystoreError::new(ErrorCode::ExecFailed, "CSPRNG failure"))?;
        let b64 = Zeroizing::new(STANDARD.encode(*raw));
        let stdin_cmd = Zeroizing::new(format!(
            "add-generic-password -s \"{KEYCHAIN_SERVICE}\" -a \"{KEYCHAIN_ACCOUNT}\" -w \"{}\"\n",
            b64.as_str()
        ));

        match self
            .runner
            .run_with_stdin("/usr/bin/security", &["-i"], stdin_cmd.as_str())
        {
            Ok(res) if res.stderr.trim().is_empty() => {
                *cache = Some(raw.clone());
                Ok(raw)
            }
            Ok(res) => {
                if is_macos_duplicate(&res.stderr, None) {
                    let winner = self.find_master_key()?.ok_or_else(|| {
                        KeystoreError::new(
                            ErrorCode::KeystoreUnavailable,
                            "macOS Keychain master key not found (not initialized yet)",
                        )
                    })?;
                    *cache = Some(winner.clone());
                    Ok(winner)
                } else {
                    Err(KeystoreError::new(
                        ErrorCode::KeystoreUnavailable,
                        format!(
                            "Unable to store master key in macOS Keychain: {}",
                            truncate_diag(&res.stderr)
                        ),
                    ))
                }
            }
            Err(err) => {
                if is_macos_duplicate(&err.stderr, err.code) {
                    let winner = self.find_master_key()?.ok_or_else(|| {
                        KeystoreError::new(
                            ErrorCode::KeystoreUnavailable,
                            "macOS Keychain master key not found (not initialized yet)",
                        )
                    })?;
                    *cache = Some(winner.clone());
                    Ok(winner)
                } else {
                    Err(KeystoreError::new(
                        ErrorCode::KeystoreUnavailable,
                        format_failure("Unable to store master key in macOS Keychain", &err),
                    ))
                }
            }
        }
    }
}

impl<R: CommandRunner> KeyProtector for MacOsKeychainProtector<R> {
    fn backend(&self) -> &'static str {
        "macos-keychain"
    }

    fn available(&self) -> bool {
        cfg!(target_os = "macos") && command_exists_on_path_no_spawn("/usr/bin/security", "")
    }

    fn protect(&self, bytes: &[u8], label: &str) -> Result<Vec<u8>, KeystoreError> {
        let key = self.get_or_create_master_key(true)?;
        wrap_with_master_key(&key, bytes, label)
    }

    fn unprotect(&self, bytes: &[u8], label: &str) -> Result<Zeroizing<Vec<u8>>, KeystoreError> {
        let key = self.get_or_create_master_key(false)?;
        unwrap_with_master_key(&key, bytes, label)
    }
}

pub struct LinuxSecretServiceProtector<R: CommandRunner = SystemCommandRunner> {
    runner: R,
    lock_path: PathBuf,
    cached_root: Mutex<Option<Zeroizing<[u8; DEK_BYTE_LENGTH]>>>,
}

impl<R: CommandRunner> LinuxSecretServiceProtector<R> {
    pub fn new(runner: R, lock_path: Option<PathBuf>) -> Self {
        Self {
            runner,
            lock_path: lock_path.unwrap_or_else(default_linux_lock_path),
            cached_root: Mutex::new(None),
        }
    }

    fn lookup_master_key(&self) -> Result<Option<Zeroizing<[u8; DEK_BYTE_LENGTH]>>, KeystoreError> {
        match self.runner.run(
            "secret-tool",
            &[
                "lookup",
                "service",
                KEYCHAIN_SERVICE,
                "account",
                KEYCHAIN_ACCOUNT,
            ],
        ) {
            Ok(out) => {
                if out.stdout.is_empty() {
                    return Ok(None);
                }
                let bytes =
                    decode_strict_non_empty_b64(&out.stdout, "Linux Secret Service master key")?;
                let arr: [u8; DEK_BYTE_LENGTH] = bytes.as_slice().try_into().map_err(|_| {
                    KeystoreError::new(
                        ErrorCode::ExecFailed,
                        "Stored keyring master key has invalid length",
                    )
                })?;
                Ok(Some(Zeroizing::new(arr)))
            }
            Err(err) => {
                if err.code == Some(1) && err.stderr.trim().is_empty() {
                    Ok(None)
                } else {
                    Err(KeystoreError::new(
                        ErrorCode::KeystoreUnavailable,
                        format_failure(
                            "Unable to read master key from Linux Secret Service keyring",
                            &err,
                        ),
                    ))
                }
            }
        }
    }

    fn get_or_create_master_key(
        &self,
        create_if_missing: bool,
    ) -> Result<Zeroizing<[u8; DEK_BYTE_LENGTH]>, KeystoreError> {
        let mut cache = self
            .cached_root
            .lock()
            .map_err(|_| KeystoreError::new(ErrorCode::ExecFailed, "Keystore mutex poisoned"))?;
        if let Some(existing) = cache.as_ref() {
            return Ok(existing.clone());
        }

        if let Some(existing) = self.lookup_master_key()? {
            *cache = Some(existing.clone());
            return Ok(existing);
        }
        if !create_if_missing {
            return Err(KeystoreError::new(
                ErrorCode::KeystoreUnavailable,
                "Linux Secret Service master key not found (not initialized yet)",
            ));
        }

        let created = with_exclusive_file_lock(&self.lock_path, || {
            if let Some(rechecked) = self.lookup_master_key()? {
                return Ok(rechecked);
            }
            let mut raw = Zeroizing::new([0u8; DEK_BYTE_LENGTH]);
            getrandom::getrandom(raw.as_mut())
                .map_err(|_| KeystoreError::new(ErrorCode::ExecFailed, "CSPRNG failure"))?;
            let b64 = Zeroizing::new(STANDARD.encode(*raw));
            self.runner
                .run_with_stdin(
                    "secret-tool",
                    &[
                        "store",
                        "--label=AgentLink Vault Master Key",
                        "service",
                        KEYCHAIN_SERVICE,
                        "account",
                        KEYCHAIN_ACCOUNT,
                    ],
                    b64.as_str(),
                )
                .map_err(|err| {
                    KeystoreError::new(
                        ErrorCode::KeystoreUnavailable,
                        format_failure("Unable to access Linux Secret Service keyring", &err),
                    )
                })?;
            Ok(raw)
        })?;
        *cache = Some(created.clone());
        Ok(created)
    }
}

impl<R: CommandRunner> KeyProtector for LinuxSecretServiceProtector<R> {
    fn backend(&self) -> &'static str {
        "linux-secret-service"
    }

    fn available(&self) -> bool {
        cfg!(target_os = "linux")
            && has_linux_session_bus(
                std::env::var("DBUS_SESSION_BUS_ADDRESS").ok().as_deref(),
                std::env::var("XDG_RUNTIME_DIR").ok().as_deref(),
            )
            && command_exists_on_path_no_spawn(
                "secret-tool",
                &std::env::var("PATH").unwrap_or_default(),
            )
    }

    fn protect(&self, bytes: &[u8], label: &str) -> Result<Vec<u8>, KeystoreError> {
        let key = self.get_or_create_master_key(true)?;
        wrap_with_master_key(&key, bytes, label)
    }

    fn unprotect(&self, bytes: &[u8], label: &str) -> Result<Zeroizing<Vec<u8>>, KeystoreError> {
        let key = self.get_or_create_master_key(false)?;
        unwrap_with_master_key(&key, bytes, label)
    }
}

pub struct UnavailableKeyProtector;

impl KeyProtector for UnavailableKeyProtector {
    fn backend(&self) -> &'static str {
        "unavailable"
    }

    fn available(&self) -> bool {
        false
    }

    fn protect(&self, _bytes: &[u8], _label: &str) -> Result<Vec<u8>, KeystoreError> {
        Err(KeystoreError::new(
            ErrorCode::KeystoreUnavailable,
            "No OS keystore backend is available on this system",
        ))
    }

    fn unprotect(&self, _bytes: &[u8], _label: &str) -> Result<Zeroizing<Vec<u8>>, KeystoreError> {
        Err(KeystoreError::new(
            ErrorCode::KeystoreUnavailable,
            "No OS keystore backend is available on this system",
        ))
    }
}

pub fn create_default_key_protector() -> Box<dyn KeyProtector> {
    #[cfg(windows)]
    {
        let p = WindowsDpapiProtector;
        if p.available() {
            return Box::new(p);
        }
    }
    #[cfg(target_os = "macos")]
    {
        let p = MacOsKeychainProtector::new(SystemCommandRunner);
        if p.available() {
            return Box::new(p);
        }
    }
    #[cfg(target_os = "linux")]
    {
        let p = LinuxSecretServiceProtector::new(SystemCommandRunner, None);
        if p.available() {
            return Box::new(p);
        }
    }
    Box::new(UnavailableKeyProtector)
}
