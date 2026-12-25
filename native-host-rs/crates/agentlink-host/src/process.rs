use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::{oneshot, Mutex};

pub const MAX_STDIO_LINE_BYTES: usize = 16 * 1024 * 1024;
pub const PERSISTENT_TEARDOWN_GRACE_MS: u64 = 1_500;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Strict LF (0x0A) byte-buffered line scanner. Trims an optional trailing CR (0x0D).
/// Never splits on Unicode U+2028 or U+2029 inside valid NDJSON strings.
pub struct LineScanner {
    max_line_bytes: usize,
    pending: Vec<u8>,
    dropping_oversized: bool,
}

impl LineScanner {
    pub fn new(max_line_bytes: usize) -> Self {
        Self {
            max_line_bytes,
            pending: Vec::new(),
            dropping_oversized: false,
        }
    }

    fn decode_line(bytes: &[u8]) -> String {
        let trimmed = bytes.strip_suffix(&[0x0D]).unwrap_or(bytes);
        String::from_utf8_lossy(trimmed).into_owned()
    }

    pub fn push(
        &mut self,
        chunk: &[u8],
        on_line: &mut dyn FnMut(String),
        on_overflow: &mut dyn FnMut(usize),
    ) {
        let mut offset = 0usize;
        while offset < chunk.len() {
            let Some(rel_nl) = chunk[offset..].iter().position(|&b| b == 0x0A) else {
                if !self.dropping_oversized {
                    let tail = &chunk[offset..];
                    if self.pending.len() + tail.len() > self.max_line_bytes {
                        self.pending.clear();
                        self.dropping_oversized = true;
                        on_overflow(self.max_line_bytes);
                    } else {
                        self.pending.extend_from_slice(tail);
                    }
                }
                return;
            };

            let nl_idx = offset + rel_nl;
            if self.dropping_oversized {
                self.dropping_oversized = false;
                offset = nl_idx + 1;
                continue;
            }

            let slice = &chunk[offset..nl_idx];
            if self.pending.is_empty() {
                if slice.len() > self.max_line_bytes {
                    on_overflow(self.max_line_bytes);
                } else {
                    on_line(Self::decode_line(slice));
                }
            } else if self.pending.len() + slice.len() > self.max_line_bytes {
                self.pending.clear();
                on_overflow(self.max_line_bytes);
            } else {
                self.pending.extend_from_slice(slice);
                let line = Self::decode_line(&self.pending);
                self.pending.clear();
                on_line(line);
            }
            offset = nl_idx + 1;
        }
    }

    pub fn finish(&mut self, on_line: &mut dyn FnMut(String)) {
        if !self.dropping_oversized && !self.pending.is_empty() {
            let line = Self::decode_line(&self.pending);
            self.pending.clear();
            on_line(line);
        }
    }
}

pub async fn scan_async_reader<R, L, O>(
    mut reader: R,
    max_line_bytes: usize,
    mut on_line: L,
    mut on_overflow: O,
) where
    R: AsyncRead + Unpin,
    L: FnMut(String),
    O: FnMut(usize),
{
    let mut scanner = LineScanner::new(max_line_bytes);
    let mut buf = vec![0u8; 16 * 1024];
    loop {
        match reader.read(&mut buf).await {
            Ok(0) | Err(_) => break,
            Ok(n) => scanner.push(&buf[..n], &mut on_line, &mut on_overflow),
        }
    }
    scanner.finish(&mut on_line);
}

pub fn configure_command(cmd: &mut Command) {
    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(unix)]
    {
        cmd.process_group(0);
    }
    let _ = cmd;
}

pub fn kill_process_tree(pid: u32) {
    if pid == 0 {
        return;
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let _ = std::process::Command::new("taskkill")
            .args(["/T", "/F", "/PID", &pid.to_string()])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW)
            .spawn();
    }
    #[cfg(unix)]
    {
        let _ = std::process::Command::new("kill")
            .args(["-TERM", &format!("-{pid}")])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_secs(2));
            let _ = std::process::Command::new("kill")
                .args(["-KILL", &format!("-{pid}")])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn();
        });
    }
}

pub type LineCallback = Arc<dyn Fn(String) + Send + Sync>;

pub struct SpawnSpec {
    pub executable: String,
    pub args: Vec<String>,
    pub cwd: PathBuf,
    pub stdin_text: Option<String>,
    pub env: HashMap<String, String>,
    pub timeout_ms: u64,
    pub max_line_bytes: usize,
    pub on_stdout_line: LineCallback,
    pub on_stderr_line: LineCallback,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ProcessOutcome {
    pub exit_code: i32,
    pub timed_out: bool,
    pub cancelled: bool,
}

pub struct RunningProcess {
    pub pid: Option<u32>,
    cancelled: Arc<AtomicBool>,
    pub done: oneshot::Receiver<ProcessOutcome>,
}

impl RunningProcess {
    pub fn cancel(&self) {
        if !self.cancelled.swap(true, Ordering::SeqCst) {
            if let Some(pid) = self.pid {
                kill_process_tree(pid);
            }
        }
    }
}

fn spawn_child(
    executable: &str,
    args: &[String],
    cwd: &Path,
    env: &HashMap<String, String>,
) -> std::io::Result<Child> {
    let mut cmd = Command::new(executable);
    cmd.args(args)
        .current_dir(cwd)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    for (k, v) in env {
        cmd.env(k, v);
    }
    configure_command(&mut cmd);
    cmd.spawn()
}

pub fn spawn_safe_process(spec: SpawnSpec) -> RunningProcess {
    let cancelled = Arc::new(AtomicBool::new(false));
    let (done_tx, done_rx) = oneshot::channel();

    let spawned = spawn_child(&spec.executable, &spec.args, &spec.cwd, &spec.env);
    let mut child = match spawned {
        Ok(c) => c,
        Err(err) => {
            (spec.on_stderr_line)(err.to_string());
            let _ = done_tx.send(ProcessOutcome {
                exit_code: 1,
                timed_out: false,
                cancelled: false,
            });
            return RunningProcess {
                pid: None,
                cancelled,
                done: done_rx,
            };
        }
    };

    let pid = child.id();
    let cancelled_clone = cancelled.clone();
    let timed_out = Arc::new(AtomicBool::new(false));
    let timed_out_clone = timed_out.clone();

    if let Some(mut stdin) = child.stdin.take() {
        let stdin_text = spec.stdin_text;
        tokio::spawn(async move {
            if let Some(text) = stdin_text {
                let _ = stdin.write_all(text.as_bytes()).await;
            }
            let _ = stdin.shutdown().await;
        });
    }

    let stdout_task = child.stdout.take().map(|stdout| {
        let cb = spec.on_stdout_line.clone();
        let err_cb = spec.on_stderr_line.clone();
        let max = spec.max_line_bytes;
        tokio::spawn(async move {
            scan_async_reader(
                stdout,
                max,
                move |line| cb(line),
                move |m| err_cb(format!("Dropped stdout line exceeding {m} bytes")),
            )
            .await;
        })
    });

    let stderr_task = child.stderr.take().map(|stderr| {
        let cb = spec.on_stderr_line.clone();
        let err_cb = spec.on_stderr_line.clone();
        let max = spec.max_line_bytes;
        tokio::spawn(async move {
            scan_async_reader(
                stderr,
                max,
                move |line| cb(line),
                move |m| err_cb(format!("Dropped stderr line exceeding {m} bytes")),
            )
            .await;
        })
    });

    let timeout_ms = spec.timeout_ms;
    tokio::spawn(async move {
        let timeout = tokio::time::sleep(Duration::from_millis(timeout_ms));
        tokio::pin!(timeout);

        let status = tokio::select! {
            res = child.wait() => res.ok(),
            _ = &mut timeout => {
                timed_out_clone.store(true, Ordering::SeqCst);
                if let Some(p) = pid {
                    kill_process_tree(p);
                }
                let _ = child.kill().await;
                child.wait().await.ok()
            }
        };

        if let Some(t) = stdout_task {
            let _ = t.await;
        }
        if let Some(t) = stderr_task {
            let _ = t.await;
        }

        let exit_code = status.and_then(|s| s.code()).unwrap_or(1);
        let _ = done_tx.send(ProcessOutcome {
            exit_code,
            timed_out: timed_out_clone.load(Ordering::SeqCst),
            cancelled: cancelled_clone.load(Ordering::SeqCst),
        });
    });

    RunningProcess {
        pid,
        cancelled,
        done: done_rx,
    }
}

pub struct PersistentSpawnSpec {
    pub executable: String,
    pub args: Vec<String>,
    pub cwd: PathBuf,
    pub env: HashMap<String, String>,
    pub max_line_bytes: usize,
    pub graceful_shutdown_ms: u64,
    pub on_stdout_line: LineCallback,
    pub on_stderr_line: LineCallback,
}

pub struct PersistentProcess {
    pub pid: Option<u32>,
    stdin: Arc<Mutex<Option<ChildStdin>>>,
    exited: Arc<AtomicBool>,
    kill_issued: Arc<AtomicBool>,
    graceful_shutdown_ms: u64,
    exit_rx: Arc<Mutex<Option<oneshot::Receiver<i32>>>>,
}

impl PersistentProcess {
    pub fn spawn(spec: PersistentSpawnSpec) -> std::io::Result<Self> {
        let mut child = spawn_child(&spec.executable, &spec.args, &spec.cwd, &spec.env)?;
        let pid = child.id();
        let stdin = Arc::new(Mutex::new(child.stdin.take()));
        let exited = Arc::new(AtomicBool::new(false));
        let kill_issued = Arc::new(AtomicBool::new(false));
        let (exit_tx, exit_rx) = oneshot::channel();

        let stdout_task = child.stdout.take().map(|stdout| {
            let cb = spec.on_stdout_line.clone();
            let err_cb = spec.on_stderr_line.clone();
            let max = spec.max_line_bytes;
            tokio::spawn(async move {
                scan_async_reader(
                    stdout,
                    max,
                    move |line| cb(line),
                    move |m| err_cb(format!("Dropped stdout line exceeding {m} bytes")),
                )
                .await;
            })
        });

        let stderr_task = child.stderr.take().map(|stderr| {
            let cb = spec.on_stderr_line.clone();
            let err_cb = spec.on_stderr_line.clone();
            let max = spec.max_line_bytes;
            tokio::spawn(async move {
                scan_async_reader(
                    stderr,
                    max,
                    move |line| cb(line),
                    move |m| err_cb(format!("Dropped stderr line exceeding {m} bytes")),
                )
                .await;
            })
        });

        let exited_flag = exited.clone();
        tokio::spawn(async move {
            let status = child.wait().await.ok();
            if let Some(t) = stdout_task {
                let _ = t.await;
            }
            if let Some(t) = stderr_task {
                let _ = t.await;
            }
            exited_flag.store(true, Ordering::SeqCst);
            let _ = exit_tx.send(status.and_then(|s| s.code()).unwrap_or(1));
        });

        Ok(Self {
            pid,
            stdin,
            exited,
            kill_issued,
            graceful_shutdown_ms: spec.graceful_shutdown_ms,
            exit_rx: Arc::new(Mutex::new(Some(exit_rx))),
        })
    }

    pub fn is_exited(&self) -> bool {
        self.exited.load(Ordering::SeqCst)
    }

    pub async fn write_line(&self, line: &str) -> Result<(), String> {
        if self.is_exited() {
            return Err("Cannot write to exited persistent process".to_string());
        }
        let mut guard = self.stdin.lock().await;
        let Some(stdin) = guard.as_mut() else {
            return Err("Cannot write to closed persistent process stdin".to_string());
        };
        let payload = if line.ends_with('\n') {
            line.to_string()
        } else {
            format!("{line}\n")
        };
        stdin
            .write_all(payload.as_bytes())
            .await
            .map_err(|e| e.to_string())?;
        stdin.flush().await.map_err(|e| e.to_string())
    }

    pub async fn close_stdin(&self) {
        let mut guard = self.stdin.lock().await;
        if let Some(mut s) = guard.take() {
            let _ = s.shutdown().await;
        }
    }

    pub fn kill(&self) {
        if !self.kill_issued.swap(true, Ordering::SeqCst) && !self.is_exited() {
            if let Some(pid) = self.pid {
                kill_process_tree(pid);
            }
        }
    }

    pub async fn shutdown(&self, grace_ms: Option<u64>) -> i32 {
        self.close_stdin().await;
        let grace = Duration::from_millis(grace_ms.unwrap_or(self.graceful_shutdown_ms));
        let rx = self.exit_rx.lock().await.take();
        let Some(mut rx) = rx else {
            return if self.is_exited() { 0 } else { 1 };
        };
        tokio::select! {
            res = &mut rx => res.unwrap_or(1),
            _ = tokio::time::sleep(grace) => {
                self.kill();
                rx.await.unwrap_or(1)
            }
        }
    }
}
