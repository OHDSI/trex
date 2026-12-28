use crate::validation::strip_credentials;
use std::error::Error;
use std::io::Read;
use std::os::unix::process::CommandExt;
use std::process::{Command, Stdio};
use std::sync::{mpsc, Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

/// Deadline for `trex_devx_run_command(path, command)` callers that don't
/// pass one. Long enough for a cold `npm install`, short enough that a
/// command waiting on stdin can't wedge an agent turn forever.
pub const DEFAULT_TIMEOUT_MS: u64 = 600_000;
/// Upper bound for an explicit timeout; anything larger is clamped.
pub const MAX_TIMEOUT_MS: u64 = 3_600_000;

// SSH_AUTH_SOCK deliberately excluded: it forwards live signing authority
// (auth as the host to every trusting SSH endpoint), not a static secret.
// This repo's GitHub auth is HTTPS-token based and commit signing uses a
// materialized key file, so no consumer needs it; DEVX_CHILD_ENV_EXTRA is
// the way back for a deployment with a real SSH-remote workflow.
//
// PIP_INDEX_URL/PIP_EXTRA_INDEX_URL/GOPROXY and CARGO_REGISTRY_TOKEN are also
// deliberately excluded: the first three routinely embed credentials in the
// URL itself, and the last is a token outright. Use DEVX_CHILD_ENV_EXTRA.
const ALLOWED_EXACT: &[&str] = &[
    "PATH", "HOME", "SHELL", "USER", "LOGNAME", "TERM", "TZ", "TMPDIR", "LANG",
    "PWD", "DENO_DIR", "CARGO_HOME", "RUSTUP_HOME",
    "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy",
    "JAVA_HOME", "GOPATH", "GOCACHE", "GOMODCACHE", "GRADLE_USER_HOME", "MAVEN_OPTS",
];
const ALLOWED_PREFIX: &[&str] = &["LC_", "NODE_", "npm_config_", "NPM_CONFIG_", "YARN_", "PNPM_"];

// A prefix admits names nobody vetted one by one, so anything that reads as
// a credential is refused even when its prefix is allowed. Over-refusing is
// recoverable via DEVX_CHILD_ENV_EXTRA; under-refusing leaks a secret.
const SECRET_MARKERS: &[&str] = &["AUTH", "TOKEN", "SECRET", "PASSWORD", "PASSWD", "CREDENTIAL"];

fn looks_secret(name: &str) -> bool {
    let upper = name.to_ascii_uppercase();
    SECRET_MARKERS.iter().any(|m| upper.contains(m))
}

/// Filter a parent environment down to what a workspace command legitimately
/// needs. Allowlist, not denylist: a newly added secret must not become
/// reachable by default just because nobody remembered to deny it.
pub fn filtered_env<I>(parent: I, extra: Option<&str>) -> Vec<(String, String)>
where
    I: IntoIterator<Item = (String, String)>,
{
    let extras: Vec<&str> = extra
        .map(|s| s.split(',').map(str::trim).filter(|s| !s.is_empty()).collect())
        .unwrap_or_default();
    parent
        .into_iter()
        .filter(|(k, _)| {
            ALLOWED_EXACT.contains(&k.as_str())
                || (ALLOWED_PREFIX.iter().any(|p| k.starts_with(p)) && !looks_secret(k))
                || extras.contains(&k.as_str())
        })
        .collect()
}

/// Run a git command in the given working directory.
pub fn run_git(args: &[&str], cwd: &str) -> Result<String, Box<dyn Error>> {
    let extra = std::env::var("DEVX_CHILD_ENV_EXTRA").ok();
    let output = Command::new("git")
        .args(args)
        .current_dir(cwd)
        // env_clear THEN allowlist THEN the explicit GIT_* below — reversing
        // this order wipes the GIT_CONFIG_* set just below it too.
        .env_clear()
        .envs(filtered_env(std::env::vars(), extra.as_deref()))
        .env("GIT_TERMINAL_PROMPT", "0")
        // Mark all directories as safe to avoid "dubious ownership" errors
        // in container environments where git may run as a different user.
        // Identity (user.name/email) deliberately NOT injected here: GIT_CONFIG_*
        // env outranks .git/config, and per-user identity + SSH signing live in
        // the repo's devx-written include file (functions/git_identity.ts).
        // Callers that commit before that file can exist (git_init) pass a
        // scoped `-c` fallback identity instead.
        .env("GIT_CONFIG_COUNT", "1")
        .env("GIT_CONFIG_KEY_0", "safe.directory")
        .env("GIT_CONFIG_VALUE_0", "*")
        .output()
        .map_err(|e| format!("git spawn failed: {e}"))?;

    let stdout = String::from_utf8_lossy(&output.stdout).to_string();
    let stderr = String::from_utf8_lossy(&output.stderr).to_string();

    if !output.status.success() {
        let raw = if stderr.is_empty() { &stdout } else { &stderr };
        let safe_err = strip_credentials(raw);
        // Name the subcommand, skipping any leading `-c key=val` config pairs.
        let subcommand = {
            let mut it = args.iter();
            let mut sub = args.first().copied().unwrap_or("?");
            while let Some(a) = it.next() {
                if *a == "-c" {
                    it.next(); // skip the key=val
                } else {
                    sub = a;
                    break;
                }
            }
            sub
        };
        return Err(format!("git {} failed: {}", subcommand, safe_err).into());
    }

    Ok(stdout.trim().to_string())
}

/// Result of a command run under a deadline.
#[derive(Debug, Clone)]
pub struct CommandOutcome {
    pub ok: bool,
    pub exit_code: i32,
    pub stdout: String,
    pub stderr: String,
    pub timed_out: bool,
    pub wall_ms: u128,
}

impl CommandOutcome {
    /// stdout then stderr, each trimmed, newline-separated when both exist.
    pub fn combined(&self) -> String {
        combine_output(&self.stdout, &self.stderr)
    }

    /// The JSON row `trex_devx_run_command*` returns. `output` stays for
    /// existing callers but now carries both streams.
    pub fn to_json(&self) -> String {
        serde_json::json!({
            "ok": self.ok,
            "exit_code": self.exit_code,
            "stdout": self.stdout,
            "stderr": self.stderr,
            "output": self.combined(),
            "timed_out": self.timed_out,
            "wall_ms": self.wall_ms as u64,
        })
        .to_string()
    }
}

pub fn combine_output(stdout: &str, stderr: &str) -> String {
    let (o, e) = (stdout.trim(), stderr.trim());
    match (o.is_empty(), e.is_empty()) {
        (false, false) => format!("{o}\n{e}"),
        (false, true) => o.to_string(),
        (true, _) => e.to_string(),
    }
}

/// Parse a timeout-in-milliseconds parameter. Empty/invalid/non-positive
/// values fall back to the default; larger values are clamped.
pub fn parse_timeout_ms(raw: &str) -> u64 {
    match raw.trim().parse::<f64>() {
        Ok(v) if v.is_finite() && v >= 1.0 => (v as u64).min(MAX_TIMEOUT_MS),
        _ => DEFAULT_TIMEOUT_MS,
    }
}

/// Output a reader thread has seen so far, plus a receiver that fires at EOF.
/// Appending as bytes arrive (rather than sending once at EOF) means a
/// descendant that keeps the pipe open can't make already-written output
/// unreachable: the caller can stop waiting and take what is buffered.
struct Reader {
    buf: Arc<Mutex<Vec<u8>>>,
    done: mpsc::Receiver<()>,
}

impl Reader {
    fn take(&self) -> String {
        let b = self.buf.lock().map(|b| b.clone()).unwrap_or_default();
        String::from_utf8_lossy(&b).to_string()
    }
}

fn spawn_reader<R: Read + Send + 'static>(mut r: R) -> Reader {
    let (tx, done) = mpsc::channel();
    let buf = Arc::new(Mutex::new(Vec::new()));
    let sink = Arc::clone(&buf);
    thread::spawn(move || {
        let mut chunk = [0u8; 8192];
        loop {
            match r.read(&mut chunk) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    if let Ok(mut b) = sink.lock() {
                        b.extend_from_slice(&chunk[..n]);
                    }
                }
            }
        }
        let _ = tx.send(());
    });
    Reader { buf, done }
}

/// How long to wait for EOF once the main child is gone. Fixed and short:
/// anything still holding the pipes after this is a leftover job, and its
/// later output isn't part of this command's result.
const EOF_GRACE: Duration = Duration::from_secs(1);

pub(crate) fn kill_group(pid: u32) {
    // The child was started as its own process-group leader, so -pid hits
    // it and every descendant that didn't move to another group.
    unsafe {
        libc::kill(-(pid as i32), libc::SIGKILL);
    }
}

/// A process-group leader, as seen without reaping it (WNOWAIT).
#[derive(Debug, PartialEq)]
pub(crate) enum Leader {
    Running,
    /// Exited but not yet reaped: the zombie still holds the pid, so the group
    /// id cannot have been recycled and killing the group is safe.
    Exited,
    /// Already reaped by someone else (ECHILD). Its pid, and so the group id,
    /// may now belong to an unrelated process: never signal it.
    Gone,
}

pub(crate) fn leader_state(pid: u32) -> Leader {
    unsafe {
        let mut info: libc::siginfo_t = std::mem::zeroed();
        let rc = libc::waitid(
            libc::P_PID,
            pid as libc::id_t,
            &mut info,
            libc::WEXITED | libc::WNOHANG | libc::WNOWAIT,
        );
        if rc == -1 {
            // EINTR and the like: look again on the next call.
            return if std::io::Error::last_os_error().raw_os_error() == Some(libc::ECHILD) {
                Leader::Gone
            } else {
                Leader::Running
            };
        }
        // WNOHANG leaves si_pid at 0 while the child is still running.
        if info.si_pid() != 0 {
            Leader::Exited
        } else {
            Leader::Running
        }
    }
}

/// Run an allowlisted command in the given working directory, killing its
/// whole process group if it outlives `timeout`.
pub fn run_command_with_timeout(
    cmd: &str,
    args: &[&str],
    cwd: &str,
    timeout: Duration,
) -> Result<CommandOutcome, Box<dyn Error>> {
    let extra = std::env::var("DEVX_CHILD_ENV_EXTRA").ok();
    let start = Instant::now();
    let mut child = Command::new(cmd)
        .args(args)
        .current_dir(cwd)
        .env_clear()
        .envs(filtered_env(std::env::vars(), extra.as_deref()))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .process_group(0)
        .spawn()
        .map_err(|e| format!("{cmd} spawn failed: {e}"))?;

    let out = spawn_reader(child.stdout.take().expect("piped stdout"));
    let err = spawn_reader(child.stderr.take().expect("piped stderr"));
    let deadline = start + timeout;

    let mut timed_out = false;
    let status = loop {
        match leader_state(child.id()) {
            Leader::Exited => {
                // The leader is a zombie, not yet reaped, so its pid (= pgid)
                // can't be recycled: kill the background jobs it left in its
                // group so they neither outlive the command nor hold the pipes.
                kill_group(child.id());
                break child.wait().ok();
            }
            // Reaped elsewhere: the pgid may be recycled, so no group kill.
            Leader::Gone => break child.wait().ok(),
            Leader::Running => {}
        }
        if Instant::now() >= deadline {
            timed_out = true;
            kill_group(child.id());
            let _ = child.kill();
            break child.wait().ok();
        }
        thread::sleep(Duration::from_millis(10));
    };
    // Whatever escaped the group (setsid) may still hold the pipes: wait a
    // short fixed grace for EOF, then take what has been buffered.
    let until = Instant::now() + EOF_GRACE;
    for r in [&out, &err] {
        let _ = r.done.recv_timeout(until.saturating_duration_since(Instant::now()));
    }
    let stdout = out.take();
    let stderr = err.take();

    let exit_code = if timed_out { -1 } else { status.and_then(|s| s.code()).unwrap_or(-1) };
    let ok = !timed_out && status.map(|s| s.success()).unwrap_or(false);
    Ok(CommandOutcome { ok, exit_code, stdout, stderr, timed_out, wall_ms: start.elapsed().as_millis() })
}

/// Run an allowlisted command in the given working directory under the
/// default deadline. Returns (success, exit_code, stdout, stderr).
pub fn run_command(cmd: &str, args: &[&str], cwd: &str) -> Result<(bool, i32, String, String), Box<dyn Error>> {
    let o = run_command_with_timeout(cmd, args, cwd, Duration::from_millis(DEFAULT_TIMEOUT_MS))?;
    if o.timed_out {
        return Err(format!("{cmd} timed out after {}s", DEFAULT_TIMEOUT_MS / 1000).into());
    }
    Ok((o.ok, o.exit_code, o.stdout, o.stderr))
}

#[cfg(test)]
mod run_tests {
    use super::{combine_output, run_command_with_timeout};
    use std::time::{Duration, Instant};

    fn tmp() -> String {
        std::env::temp_dir().to_string_lossy().to_string()
    }

    #[test]
    fn hanging_command_times_out_and_is_killed() {
        let start = Instant::now();
        let out = run_command_with_timeout("sh", &["-c", "sleep 5"], &tmp(), Duration::from_millis(500)).unwrap();
        assert!(out.timed_out, "expected timed_out");
        assert!(!out.ok);
        assert!(start.elapsed() < Duration::from_secs(3), "child was not killed promptly: {:?}", start.elapsed());
        assert!(out.wall_ms >= 450 && out.wall_ms < 3000, "wall_ms = {}", out.wall_ms);
    }

    #[test]
    fn timeout_kills_the_whole_process_group() {
        // The grandchild `sleep` holds the pipes open; killing only `sh`
        // would leave the readers blocked until it exits on its own.
        let start = Instant::now();
        let out = run_command_with_timeout("sh", &["-c", "echo started; sleep 5; echo never"], &tmp(), Duration::from_millis(500)).unwrap();
        assert!(out.timed_out);
        assert!(start.elapsed() < Duration::from_secs(3));
        assert_eq!(out.stdout.trim(), "started", "partial output must survive a timeout");
    }

    #[test]
    fn backgrounded_job_holding_pipes_does_not_pin_the_caller() {
        // `sh` exits at once but its background job inherits the pipes; the
        // output written before exit must come back promptly, not at the deadline.
        let start = Instant::now();
        let out = run_command_with_timeout("sh", &["-c", "echo hello; (sleep 30) &"], &tmp(), Duration::from_secs(20)).unwrap();
        assert!(start.elapsed() < Duration::from_secs(5), "blocked for {:?}", start.elapsed());
        assert!(!out.timed_out);
        assert!(out.ok);
        assert_eq!(out.stdout.trim(), "hello");
    }

    #[test]
    fn setsid_escape_still_returns_buffered_output() {
        if std::process::Command::new("setsid").arg("--version").output().is_err() {
            return;
        }
        let start = Instant::now();
        let out = run_command_with_timeout("sh", &["-c", "echo hello; setsid sleep 10 &"], &tmp(), Duration::from_secs(20)).unwrap();
        assert!(start.elapsed() < Duration::from_secs(5), "blocked for {:?}", start.elapsed());
        assert_eq!(out.stdout.trim(), "hello");
    }

    #[test]
    fn keeps_stderr_when_stdout_is_non_empty() {
        let out = run_command_with_timeout("sh", &["-c", "echo out; echo err 1>&2; exit 3"], &tmp(), Duration::from_secs(10)).unwrap();
        assert!(!out.timed_out);
        assert!(!out.ok);
        assert_eq!(out.exit_code, 3);
        assert_eq!(out.stdout.trim(), "out");
        assert_eq!(out.stderr.trim(), "err");
        assert_eq!(out.combined(), "out\nerr");
    }

    #[test]
    fn normal_exit_codes() {
        let ok = run_command_with_timeout("sh", &["-c", "echo hi"], &tmp(), Duration::from_secs(10)).unwrap();
        assert!(ok.ok);
        assert_eq!(ok.exit_code, 0);
        assert!(!ok.timed_out);
        assert_eq!(ok.combined(), "hi");
        let fail = run_command_with_timeout("sh", &["-c", "exit 2"], &tmp(), Duration::from_secs(10)).unwrap();
        assert!(!fail.ok);
        assert_eq!(fail.exit_code, 2);
    }

    #[test]
    fn spawn_failure_is_an_error() {
        assert!(run_command_with_timeout("definitely-not-a-binary-xyz", &[], &tmp(), Duration::from_secs(1)).is_err());
    }

    #[test]
    fn json_row_carries_both_streams_and_timing() {
        let out = run_command_with_timeout("sh", &["-c", "echo out; echo err 1>&2"], &tmp(), Duration::from_secs(10)).unwrap();
        let v: serde_json::Value = serde_json::from_str(&out.to_json()).unwrap();
        assert_eq!(v["ok"], true);
        assert_eq!(v["exit_code"], 0);
        assert_eq!(v["stdout"].as_str().unwrap().trim(), "out");
        assert_eq!(v["stderr"].as_str().unwrap().trim(), "err");
        assert_eq!(v["output"], "out\nerr");
        assert_eq!(v["timed_out"], false);
        assert!(v["wall_ms"].is_u64());
    }

    #[test]
    fn parse_timeout_defaults_and_clamps() {
        use super::{parse_timeout_ms, DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS};
        assert_eq!(parse_timeout_ms("500"), 500);
        assert_eq!(parse_timeout_ms(" 1500.7 "), 1500);
        assert_eq!(parse_timeout_ms(""), DEFAULT_TIMEOUT_MS);
        assert_eq!(parse_timeout_ms("abc"), DEFAULT_TIMEOUT_MS);
        assert_eq!(parse_timeout_ms("0"), DEFAULT_TIMEOUT_MS);
        assert_eq!(parse_timeout_ms("-5"), DEFAULT_TIMEOUT_MS);
        assert_eq!(parse_timeout_ms("99999999999"), MAX_TIMEOUT_MS);
    }

    #[test]
    fn combine_output_joins_trimmed_streams() {
        assert_eq!(combine_output("a\n", ""), "a");
        assert_eq!(combine_output("", " b\n"), "b");
        assert_eq!(combine_output("a\n", "b\n"), "a\nb");
        assert_eq!(combine_output("", ""), "");
    }
}

#[cfg(test)]
mod tests {
    use super::filtered_env;

    fn env_of(pairs: &[(&str, &str)]) -> Vec<(String, String)> {
        pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect()
    }

    fn names(out: &[(String, String)]) -> Vec<&str> {
        out.iter().map(|(k, _)| k.as_str()).collect()
    }

    #[test]
    fn keeps_what_a_build_needs() {
        let out = filtered_env(env_of(&[
            ("PATH", "/usr/bin"), ("HOME", "/root"), ("NODE_ENV", "production"),
            ("npm_config_registry", "https://r.example"), ("LC_ALL", "C"),
            ("HTTPS_PROXY", "http://p:8080"), ("SSH_AUTH_SOCK", "/tmp/agent"),
        ]), None);
        let mut got = names(&out); got.sort();
        assert_eq!(got, vec!["HOME", "HTTPS_PROXY", "LC_ALL", "NODE_ENV", "PATH",
                             "npm_config_registry"]);
    }

    // SSH_AUTH_SOCK forwards live signing authority, not a static secret;
    // DEVX_CHILD_ENV_EXTRA is the deliberate way back for a real SSH-remote workflow.
    #[test]
    fn ssh_auth_sock_is_dropped() {
        let out = filtered_env(env_of(&[("PATH", "/usr/bin"), ("SSH_AUTH_SOCK", "/tmp/agent")]), None);
        assert_eq!(names(&out), vec!["PATH"]);
    }

    #[test]
    fn prefix_match_refuses_credential_shaped_names() {
        let out = filtered_env(env_of(&[
            ("PATH", "/usr/bin"),
            ("NODE_AUTH_TOKEN", "t"), ("npm_config__authToken", "t"), ("npm_config__auth", "t"),
            ("YARN_NPM_AUTH_TOKEN", "t"),
            ("NODE_ENV", "production"), ("NODE_PATH", "/x"),
            ("npm_config_registry", "https://r.example"), ("npm_config_cache", "/c"),
        ]), None);
        let mut got = names(&out); got.sort();
        assert_eq!(got, vec!["NODE_ENV", "NODE_PATH", "PATH", "npm_config_cache", "npm_config_registry"]);
    }

    #[test]
    fn extra_reinstates_a_refused_credential_shaped_prefix_name() {
        let out = filtered_env(env_of(&[("PATH", "/usr/bin"), ("NODE_AUTH_TOKEN", "t")]), Some("NODE_AUTH_TOKEN"));
        let mut got = names(&out); got.sort();
        assert_eq!(got, vec!["NODE_AUTH_TOKEN", "PATH"]);
    }

    #[test]
    fn drops_every_secret() {
        let out = filtered_env(env_of(&[
            ("PATH", "/usr/bin"),
            ("ANTHROPIC_API_KEY", "sk-x"), ("DATABASE_URL", "postgres://x"),
            ("LOGTO__CLIENT_SECRET", "s"), ("DISCORD_TOKEN", "t"),
            ("CLAW_CODE_USER_ID", "u"), ("AWS_SECRET_ACCESS_KEY", "k"),
        ]), None);
        assert_eq!(names(&out), vec!["PATH"]);
    }

    #[test]
    fn extra_admits_exactly_what_it_names() {
        let out = filtered_env(env_of(&[
            ("PATH", "/usr/bin"), ("FOO", "1"), ("BAR", "2"), ("BAZ", "3"),
        ]), Some("FOO,BAR"));
        let mut got = names(&out); got.sort();
        assert_eq!(got, vec!["BAR", "FOO", "PATH"]);
    }

    // GIT_* is deliberately NOT allowlisted: GIT_CONFIG_* outranks .git/config
    // and would override the per-user identity and SSH signing that
    // git_identity.ts installs there.
    #[test]
    fn git_config_env_is_not_inherited() {
        let out = filtered_env(env_of(&[
            ("PATH", "/usr/bin"), ("GIT_CONFIG_COUNT", "1"), ("GIT_AUTHOR_NAME", "x"),
        ]), None);
        assert_eq!(names(&out), vec!["PATH"]);
    }
}
