use crate::subprocess::{filtered_env, has_exited, kill_group};
use crate::validation;
use serde_json::json;
use std::collections::{HashMap, VecDeque};
use std::error::Error;
use std::io::{BufRead, BufReader, Read};
use std::os::unix::process::CommandExt;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, Once, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

#[derive(Clone, Copy, PartialEq)]
enum Status {
    Starting,
    Running,
    Stopped,
    Error,
}

impl Status {
    fn as_str(&self) -> &'static str {
        match self {
            Status::Starting => "starting",
            Status::Running => "running",
            Status::Stopped => "stopped",
            Status::Error => "error",
        }
    }
}

struct OutputLine {
    id: u64,
    text: String,
    stream: &'static str, // "stdout" or "stderr"
    timestamp_ms: u64,
    /// False for a partial line (partial_lines mode): the text the process has
    /// written so far without a newline, e.g. an interactive prompt.
    nl: bool,
}

struct ManagedProcess {
    child: Child,
    stdin: Option<std::process::ChildStdin>,
    stdout_buf: Arc<Mutex<VecDeque<OutputLine>>>,
    stderr_buf: Arc<Mutex<VecDeque<OutputLine>>>,
    status: Arc<Mutex<Status>>,
    port: Option<u16>,
    detected_url: Arc<Mutex<Option<String>>>,
    next_line_id: Arc<Mutex<u64>>,
    // --- background-shell mode (all off for the dev server) ---
    /// Started as its own process-group leader: stop and leader exit kill the
    /// whole group, so a shell's background jobs cannot outlive it.
    process_group: bool,
    /// process_input writes the text as given instead of appending "\n".
    raw_stdin: bool,
    /// Exit code once the leader has exited (128+signal when killed by one).
    exit_code: Option<i32>,
    /// Reader threads still attached to the pipes; 0 means all output is in.
    readers_open: Arc<AtomicUsize>,
    /// Highest line id handed out by process_output(id, "unread").
    read_cursor: u64,
    label: String,
    started_ms: u64,
    last_access_ms: u64,
    idle_timeout_ms: Option<u64>,
    max_lifetime_ms: Option<u64>,
}

const MAX_BUFFER_LINES: usize = 1000;
const REAPER_TICK: Duration = Duration::from_millis(250);

type Registry = Mutex<HashMap<String, ManagedProcess>>;

fn registry() -> &'static Registry {
    static REG: OnceLock<Registry> = OnceLock::new();
    REG.get_or_init(|| Mutex::new(HashMap::new()))
}

fn next_id(counter: &Arc<Mutex<u64>>) -> u64 {
    let mut n = counter.lock().unwrap();
    *n += 1;
    *n
}

fn push_line(buf: &Arc<Mutex<VecDeque<OutputLine>>>, line: OutputLine) {
    let mut b = buf.lock().unwrap();
    b.push_back(line);
    while b.len() > MAX_BUFFER_LINES {
        b.pop_front();
    }
}

/// Records the leader's exit, if it has exited. Cheap (no allocation), so it
/// may run under the Registry lock. In process-group mode the leftover group
/// members are killed BEFORE the leader is reaped: until then the zombie
/// leader keeps the group id from being recycled.
fn refresh_exit(proc: &mut ManagedProcess) {
    if proc.exit_code.is_some() {
        return;
    }
    if proc.process_group {
        if !has_exited(proc.child.id()) {
            return;
        }
        kill_group(proc.child.id());
    }
    if let Ok(Some(st)) = proc.child.try_wait() {
        use std::os::unix::process::ExitStatusExt;
        proc.exit_code = Some(st.code().unwrap_or_else(|| 128 + st.signal().unwrap_or(0)));
        *proc.status.lock().unwrap() = Status::Stopped;
    }
}

/// Kills a process removed from the Registry. Called with the lock released.
fn kill_removed(mut proc: ManagedProcess) {
    if proc.process_group && proc.exit_code.is_none() {
        kill_group(proc.child.id());
    }
    let _ = proc.child.kill();
    let _ = proc.child.wait();
}

/// Reads a pipe line by line (the dev server's mode).
fn spawn_line_reader<R: Read + Send + 'static>(
    pipe: R,
    stream: &'static str,
    buf: Arc<Mutex<VecDeque<OutputLine>>>,
    nid: Arc<Mutex<u64>>,
    open: Arc<AtomicUsize>,
    on_line: impl Fn(&str) + Send + 'static,
) {
    std::thread::spawn(move || {
        let reader = BufReader::new(pipe);
        for line in reader.lines() {
            let Ok(text) = line else { break };
            on_line(&text);
            let id = next_id(&nid);
            push_line(&buf, OutputLine { id, text, stream, timestamp_ms: now_ms(), nl: true });
        }
        open.fetch_sub(1, Ordering::SeqCst);
    });
}

/// Reads a pipe in chunks and emits whatever is pending at the end of each
/// chunk as a partial line, so a prompt the process prints without a newline
/// ("Password: ", "Proceed? [y/N] ") is visible while it waits for input. An
/// incomplete UTF-8 sequence at a chunk boundary is held back, not mangled.
fn spawn_chunk_reader<R: Read + Send + 'static>(
    mut pipe: R,
    stream: &'static str,
    buf: Arc<Mutex<VecDeque<OutputLine>>>,
    nid: Arc<Mutex<u64>>,
    open: Arc<AtomicUsize>,
) {
    std::thread::spawn(move || {
        let mut chunk = [0u8; 8192];
        let mut pending: Vec<u8> = Vec::new();
        let emit = |bytes: &[u8], nl: bool| {
            let id = next_id(&nid);
            let text = String::from_utf8_lossy(bytes).to_string();
            push_line(&buf, OutputLine { id, text, stream, timestamp_ms: now_ms(), nl });
        };
        loop {
            let n = match pipe.read(&mut chunk) {
                Ok(0) | Err(_) => break,
                Ok(n) => n,
            };
            pending.extend_from_slice(&chunk[..n]);
            while let Some(pos) = pending.iter().position(|&b| b == b'\n') {
                emit(&pending[..pos], true);
                pending.drain(..=pos);
            }
            if pending.is_empty() {
                continue;
            }
            // Keep a trailing incomplete UTF-8 sequence for the next chunk.
            let keep = match std::str::from_utf8(&pending) {
                Ok(_) => 0,
                Err(e) if e.error_len().is_none() => pending.len() - e.valid_up_to(),
                Err(_) => 0,
            };
            let cut = pending.len() - keep;
            if cut > 0 {
                emit(&pending[..cut], false);
                pending.drain(..cut);
            }
        }
        if !pending.is_empty() {
            emit(&pending, false);
        }
        open.fetch_sub(1, Ordering::SeqCst);
    });
}

/// Live processes whose id starts with `prefix`. Runs under the Registry lock.
fn live_count(reg: &mut HashMap<String, ManagedProcess>, prefix: &str) -> usize {
    reg.iter_mut()
        .filter(|(id, _)| id.starts_with(prefix))
        .map(|(_, p)| {
            refresh_exit(p);
            p
        })
        .filter(|p| p.exit_code.is_none())
        .count()
}

fn parse_limits(config: &serde_json::Value) -> Result<Vec<(String, usize)>, Box<dyn Error>> {
    let mut out = Vec::new();
    if let Some(arr) = config["limits"].as_array() {
        for l in arr {
            let prefix = l["prefix"].as_str().filter(|p| !p.is_empty()).ok_or("limits[].prefix required")?;
            let max = l["max"].as_u64().ok_or("limits[].max required")? as usize;
            out.push((prefix.to_string(), max));
        }
    }
    Ok(out)
}

fn check_limits(reg: &mut HashMap<String, ManagedProcess>, limits: &[(String, usize)]) -> Result<(), String> {
    for (prefix, max) in limits {
        let live = live_count(reg, prefix);
        if live >= *max {
            return Err(format!("process limit reached: {live} of {max} running for this scope"));
        }
    }
    Ok(())
}

/// The reaper: stops processes past their idle timeout or maximum lifetime.
/// Runs in the extension, not in a JS worker, so the bounds hold even when
/// the worker that started a process has been recycled.
fn ensure_reaper() {
    static START: Once = Once::new();
    START.call_once(|| {
        std::thread::spawn(|| loop {
            std::thread::sleep(REAPER_TICK);
            reap_expired(now_ms());
        });
    });
}

fn reap_expired(now: u64) {
    let expired: Vec<ManagedProcess> = {
        let mut reg = registry().lock().unwrap();
        let ids: Vec<String> = reg
            .iter()
            .filter(|(_, p)| {
                p.max_lifetime_ms.is_some_and(|m| now.saturating_sub(p.started_ms) > m)
                    || p.idle_timeout_ms.is_some_and(|m| now.saturating_sub(p.last_access_ms) > m)
            })
            .map(|(id, _)| id.clone())
            .collect();
        ids.iter().filter_map(|id| reg.remove(id)).collect()
    };
    for p in expired {
        kill_removed(p);
    }
}

/// On a normal server exit, kill every process group this module started:
/// group members do not get the terminal's signals, so nothing else would.
fn ensure_exit_hook() {
    static HOOK: Once = Once::new();
    extern "C" fn on_exit() {
        // try_lock: a thread that exits while holding the lock must not hang exit.
        if let Ok(reg) = registry().try_lock() {
            for p in reg.values() {
                if p.process_group && p.exit_code.is_none() {
                    kill_group(p.child.id());
                }
            }
        }
    }
    HOOK.call_once(|| unsafe {
        libc::atexit(on_exit);
    });
}

/// Start a long-lived process.
/// config_json: {"path": "/abs/path", "command": "npm run dev", "port": 3001}
///
/// Optional (background-shell mode): "port" may be omitted (no PORT is set);
/// "process_group", "partial_lines", "raw_stdin" (bools); "label" (string);
/// "idle_timeout_ms", "max_lifetime_ms" (reaped past either); "limits":
/// [{"prefix", "max"}] refuses the start while `max` live processes with that
/// id prefix already run.
pub fn process_start(process_id: &str, config_json: &str) -> Result<String, Box<dyn Error>> {
    let config: serde_json::Value =
        serde_json::from_str(config_json).map_err(|e| format!("Invalid config JSON: {e}"))?;

    let path = config["path"]
        .as_str()
        .ok_or("config.path required")?;
    let command = config["command"]
        .as_str()
        .ok_or("config.command required")?;
    let port = match &config["port"] {
        serde_json::Value::Null => None,
        v => Some(v.as_u64().ok_or("config.port must be a number")? as u16),
    };
    let process_group = config["process_group"].as_bool().unwrap_or(false);
    let partial_lines = config["partial_lines"].as_bool().unwrap_or(false);
    let raw_stdin = config["raw_stdin"].as_bool().unwrap_or(false);
    let label = config["label"].as_str().unwrap_or("").to_string();
    let idle_timeout_ms = config["idle_timeout_ms"].as_u64();
    let max_lifetime_ms = config["max_lifetime_ms"].as_u64();
    let limits = parse_limits(&config)?;

    validation::validate_workspace_path(path)?;
    let (cmd, args) = validation::validate_command(command)?;

    // Stop existing process with this ID if any; refuse over a limit before
    // anything is spawned.
    let old = {
        let mut reg = registry().lock().unwrap();
        let old = reg.remove(process_id);
        if let Err(e) = check_limits(&mut reg, &limits) {
            if let Some(o) = old {
                reg.insert(process_id.to_string(), o);
            }
            return Err(e.into());
        }
        old
    };
    if let Some(o) = old {
        kill_removed(o);
    }

    let arg_refs: Vec<&str> = args.iter().copied().collect();
    // Same opt-out as subprocess.rs's one-shot commands: a long-lived dev
    // server has broader legitimate env needs, so it shares the widening knob.
    let extra = std::env::var("DEVX_CHILD_ENV_EXTRA").ok();
    let mut command = Command::new(cmd);
    command
        .args(&arg_refs)
        .current_dir(path)
        // env_clear THEN allowlist THEN PORT — reversing this order would
        // wipe PORT and the dev server would bind wrongly.
        .env_clear()
        .envs(filtered_env(std::env::vars(), extra.as_deref()))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some(p) = port {
        command.env("PORT", p.to_string());
    }
    if process_group {
        command.process_group(0);
    }
    let mut child = command.spawn().map_err(|e| format!("{cmd} spawn failed: {e}"))?;

    let child_stdin = child.stdin.take();

    let pid = child.id();

    let stdout_buf: Arc<Mutex<VecDeque<OutputLine>>> = Arc::new(Mutex::new(VecDeque::new()));
    let stderr_buf: Arc<Mutex<VecDeque<OutputLine>>> = Arc::new(Mutex::new(VecDeque::new()));
    let status = Arc::new(Mutex::new(Status::Starting));
    let detected_url: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
    let next_line_id = Arc::new(Mutex::new(0u64));
    let readers_open = Arc::new(AtomicUsize::new(0));

    for (pipe, stream, buf) in [
        (child.stdout.take().map(|p| Box::new(p) as Box<dyn Read + Send>), "stdout", &stdout_buf),
        (child.stderr.take().map(|p| Box::new(p) as Box<dyn Read + Send>), "stderr", &stderr_buf),
    ] {
        let Some(pipe) = pipe else { continue };
        readers_open.fetch_add(1, Ordering::SeqCst);
        let buf = Arc::clone(buf);
        let nid = Arc::clone(&next_line_id);
        let open = Arc::clone(&readers_open);
        if partial_lines {
            spawn_chunk_reader(pipe, stream, buf, nid, open);
        } else if stream == "stdout" {
            let st = Arc::clone(&status);
            let url = Arc::clone(&detected_url);
            spawn_line_reader(pipe, stream, buf, nid, open, move |text| {
                // Detect URL or "listening on port" pattern
                if let Some(m) = text.find("http://localhost:") {
                    let rest = &text[m..];
                    let end = rest.find(|c: char| c.is_whitespace()).unwrap_or(rest.len());
                    let found_url = &rest[..end];
                    let mut u = url.lock().unwrap();
                    if u.is_none() {
                        *u = Some(found_url.to_string());
                        let mut s = st.lock().unwrap();
                        *s = Status::Running;
                    }
                } else if text.contains("listening on port") {
                    let mut s = st.lock().unwrap();
                    if *s == Status::Starting {
                        *s = Status::Running;
                    }
                }
            });
        } else {
            spawn_line_reader(pipe, stream, buf, nid, open, |_| {});
        }
    }

    let now = now_ms();
    let managed = ManagedProcess {
        child,
        stdin: child_stdin,
        stdout_buf,
        stderr_buf,
        status,
        port,
        detected_url,
        next_line_id,
        process_group,
        raw_stdin,
        exit_code: None,
        readers_open,
        read_cursor: 0,
        label,
        started_ms: now,
        last_access_ms: now,
        idle_timeout_ms,
        max_lifetime_ms,
    };

    // Re-check under the lock: a concurrent start may have filled the scope
    // while this one was spawning.
    let refused = {
        let mut reg = registry().lock().unwrap();
        match check_limits(&mut reg, &limits) {
            Ok(()) => {
                reg.insert(process_id.to_string(), managed);
                None
            }
            Err(e) => Some((managed, e)),
        }
    };
    if let Some((managed, e)) = refused {
        kill_removed(managed);
        return Err(e.into());
    }
    if process_group {
        ensure_exit_hook();
    }
    if idle_timeout_ms.is_some() || max_lifetime_ms.is_some() {
        ensure_reaper();
    }

    Ok(json!({"ok": true, "port": port, "pid": pid}).to_string())
}

/// Stop a managed process.
pub fn process_stop(process_id: &str, _unused: &str) -> Result<String, Box<dyn Error>> {
    let removed = registry().lock().unwrap().remove(process_id);
    if let Some(proc) = removed {
        kill_removed(proc);
        Ok(json!({"ok": true}).to_string())
    } else {
        Ok(json!({"ok": true, "message": "no such process"}).to_string())
    }
}

/// Stop every managed process whose id starts with `prefix` (non-empty).
pub fn process_stop_prefix(prefix: &str, _unused: &str) -> Result<String, Box<dyn Error>> {
    if prefix.is_empty() {
        return Err("process_stop_prefix: prefix must not be empty".into());
    }
    let removed: Vec<ManagedProcess> = {
        let mut reg = registry().lock().unwrap();
        let ids: Vec<String> = reg.keys().filter(|id| id.starts_with(prefix)).cloned().collect();
        ids.iter().filter_map(|id| reg.remove(id)).collect()
    };
    let n = removed.len();
    for p in removed {
        kill_removed(p);
    }
    Ok(json!({"ok": true, "stopped": n}).to_string())
}

/// List managed processes whose id starts with `prefix`.
pub fn process_list(prefix: &str, _unused: &str) -> Result<String, Box<dyn Error>> {
    let mut rows = Vec::new();
    {
        let mut reg = registry().lock().unwrap();
        for (id, p) in reg.iter_mut().filter(|(id, _)| id.starts_with(prefix)) {
            refresh_exit(p);
            rows.push((id.clone(), p.label.clone(), p.child.id(), p.exit_code, p.started_ms, p.last_access_ms));
        }
    }
    rows.sort_by_key(|r| r.4);
    let processes: Vec<serde_json::Value> = rows
        .into_iter()
        .map(|(id, label, pid, exit_code, started_ms, last_access_ms)| {
            json!({
                "id": id,
                "label": label,
                "pid": pid,
                "running": exit_code.is_none(),
                "exit_code": exit_code,
                "started_ms": started_ms,
                "last_access_ms": last_access_ms,
            })
        })
        .collect();
    Ok(json!({"processes": processes}).to_string())
}

/// Get status of a managed process.
pub fn process_status(process_id: &str, _unused: &str) -> Result<String, Box<dyn Error>> {
    // Critical section kept O(1): try_wait + clone Arc handles + read Copy fields,
    // then drop the global Registry lock before allocating the JSON response.
    // Holding the global lock through allocations serializes every other devx
    // process_* SQL call and can stall the DB worker pool under polling load.
    let (status_snapshot, port, url, pid, exit_code, output_done) = {
        let mut reg = registry().lock().unwrap();
        match reg.get_mut(process_id) {
            Some(proc) => {
                if proc.process_group {
                    refresh_exit(proc);
                } else if let Ok(Some(st)) = proc.child.try_wait() {
                    let mut s = proc.status.lock().unwrap();
                    if *s != Status::Stopped {
                        *s = Status::Stopped;
                    }
                    if proc.exit_code.is_none() {
                        use std::os::unix::process::ExitStatusExt;
                        proc.exit_code = Some(st.code().unwrap_or_else(|| 128 + st.signal().unwrap_or(0)));
                    }
                }
                proc.last_access_ms = now_ms();
                let status_snapshot = *proc.status.lock().unwrap();
                let url = proc.detected_url.lock().unwrap().clone();
                let done = proc.readers_open.load(Ordering::SeqCst) == 0;
                (status_snapshot, proc.port, url, proc.child.id(), proc.exit_code, done)
            }
            None => {
                return Ok(
                    json!({"status": "stopped", "port": null, "url": null, "pid": null, "exists": false})
                        .to_string(),
                );
            }
        }
    };

    Ok(json!({
        "status": status_snapshot.as_str(),
        "port": port,
        "url": url,
        "pid": pid,
        "exit_code": exit_code,
        "output_done": output_done,
    })
    .to_string())
}

/// Get output lines since a given line ID. Returns lines from both stdout and stderr merged by ID.
///
/// `since_line_id` = "unread" reads from (and advances) the process's own
/// cursor, which survives the caller: a recycled worker resumes where the last
/// read stopped. The reply also carries `running`/`exit_code`/`output_done`,
/// sampled BEFORE the lines are collected, so `output_done` true means these
/// lines are the last; and `dropped`, the lines evicted from the buffer
/// between the cursor and the first line returned.
pub fn process_output(process_id: &str, since_line_id: &str) -> Result<String, Box<dyn Error>> {
    let unread = since_line_id == "unread";

    // Clone the per-process buffer handles under the global Registry lock, then
    // drop it before iterating. Previously this function iterated up to 1000
    // buffered lines and JSON-serialized each one while the global lock was
    // held, serializing every concurrent process_* poll and stalling DB workers.
    let (stdout_buf, stderr_buf, since, exit_code, output_done) = {
        let mut reg = registry().lock().unwrap();
        match reg.get_mut(process_id) {
            Some(proc) => {
                if proc.process_group {
                    refresh_exit(proc);
                }
                proc.last_access_ms = now_ms();
                let since = if unread { proc.read_cursor } else { since_line_id.parse().unwrap_or(0) };
                let done = proc.readers_open.load(Ordering::SeqCst) == 0;
                (Arc::clone(&proc.stdout_buf), Arc::clone(&proc.stderr_buf), since, proc.exit_code, done)
            }
            None => {
                let since: u64 = since_line_id.parse().unwrap_or(0);
                return Ok(json!({"lines": [], "last_id": since, "exists": false}).to_string());
            }
        }
    };

    let mut lines = Vec::new();
    for buf in [&stdout_buf, &stderr_buf] {
        let buf = buf.lock().unwrap();
        for ol in buf.iter() {
            if ol.id > since {
                lines.push(json!({
                    "id": ol.id,
                    "type": ol.stream,
                    "text": ol.text,
                    "ts": ol.timestamp_ms,
                    "nl": ol.nl,
                }));
            }
        }
    }

    lines.sort_by_key(|l| l["id"].as_u64().unwrap_or(0));
    let last_id = lines.last().and_then(|l| l["id"].as_u64()).unwrap_or(since);
    let dropped = lines.first().and_then(|l| l["id"].as_u64()).map(|first| first.saturating_sub(since + 1)).unwrap_or(0);
    if unread {
        if let Some(proc) = registry().lock().unwrap().get_mut(process_id) {
            proc.read_cursor = proc.read_cursor.max(last_id);
        }
    }
    Ok(json!({
        "lines": lines,
        "last_id": last_id,
        "dropped": dropped,
        "running": exit_code.is_none(),
        "exit_code": exit_code,
        "output_done": output_done,
    })
    .to_string())
}

/// Write input to a managed process's stdin.
pub fn process_input(process_id: &str, input_text: &str) -> Result<String, Box<dyn Error>> {
    use std::io::Write;
    // The pipe is taken out of the entry and written with the Registry lock
    // released: a process that is not reading its stdin fills the pipe and
    // blocks the write, which must not stall every other process_* call.
    let (mut stdin, raw) = {
        let mut reg = registry().lock().unwrap();
        let Some(proc) = reg.get_mut(process_id) else {
            return Err(format!("Process not found: {process_id}").into());
        };
        proc.last_access_ms = now_ms();
        match proc.stdin.take() {
            Some(s) => (s, proc.raw_stdin),
            None => return Err("Process stdin not available".into()),
        }
    };
    let result = stdin
        .write_all(input_text.as_bytes())
        .map_err(|e| format!("Failed to write to stdin: {e}"))
        .and_then(|_| {
            if raw {
                Ok(())
            } else {
                stdin.write_all(b"\n").map_err(|e| format!("Failed to write newline: {e}"))
            }
        })
        .and_then(|_| stdin.flush().map_err(|e| format!("Failed to flush stdin: {e}")));
    if let Some(proc) = registry().lock().unwrap().get_mut(process_id) {
        proc.stdin = Some(stdin);
    }
    result?;
    Ok(json!({"ok": true}).to_string())
}

#[cfg(test)]
#[path = "process_manager_bg_tests.rs"]
mod bg_tests;

#[cfg(test)]
mod tests {
    use super::*;
    use std::thread;
    use std::time::{Duration, Instant};

    fn start_chatty_process(process_id: &str, port: u16) {
        let config = json!({
            "path": "/tmp",
            "command": "sh -c yes",
            "port": port,
        })
        .to_string();
        process_start(process_id, &config).expect("process_start failed");
    }

    fn cleanup(process_id: &str) {
        let _ = process_stop(process_id, "");
    }

    /// Concurrent polls of two distinct managed processes must not serialize
    /// through the global Registry mutex. Before the fix, `process_output`
    /// held the Registry lock while iterating up to ~1000 buffered stdout
    /// lines and JSON-serializing each one, so polls on process B blocked on
    /// the slow buffer walk for process A — exactly the failure mode that
    /// stalled the DB worker pool and made every HTTP route time out.
    #[test]
    fn process_output_does_not_serialize_across_processes() {
        let a = "test-contention-a";
        let b = "test-contention-b";
        start_chatty_process(a, 19911);
        start_chatty_process(b, 19912);

        // Let stdout readers fill the per-process buffers.
        thread::sleep(Duration::from_millis(500));

        const POLLS_PER_THREAD: usize = 200;
        const THREADS_PER_PROCESS: usize = 8;

        let start = Instant::now();
        let mut handles = Vec::new();
        for _ in 0..THREADS_PER_PROCESS {
            let id = a.to_string();
            handles.push(thread::spawn(move || {
                for _ in 0..POLLS_PER_THREAD {
                    let _ = process_output(&id, "0").unwrap();
                    let _ = process_status(&id, "").unwrap();
                }
            }));
            let id = b.to_string();
            handles.push(thread::spawn(move || {
                for _ in 0..POLLS_PER_THREAD {
                    let _ = process_output(&id, "0").unwrap();
                    let _ = process_status(&id, "").unwrap();
                }
            }));
        }
        for h in handles {
            h.join().unwrap();
        }
        let elapsed = start.elapsed();

        cleanup(a);
        cleanup(b);

        // 8 threads/process × 2 processes × 200 iterations × 2 calls = 6400 calls.
        // Measured against the original code (Registry mutex held during O(buffer)
        // JSON serialization): ~2.4s. Measured against the current fixed code
        // (O(1) critical section, per-process buffer locks): ~0.3s. The 1s
        // bound flags any regression that puts slow work back under the global
        // Registry lock.
        assert!(
            elapsed < Duration::from_secs(1),
            "concurrent polling took {:?}; likely serializing on the global Registry lock",
            elapsed
        );
        eprintln!("concurrent poll test elapsed = {:?}", elapsed);
    }

    /// env_clear() must run BEFORE the allowlist, and PORT must be set AFTER
    /// it — reversing either would leak a secret or wipe PORT, and the
    /// latter would not show up in a unit test of filtered_env alone.
    #[test]
    fn dev_server_env_is_allowlisted_and_port_survives() {
        let id = "test-env-allowlist";
        let secret_name = "DEVX_TEST_SECRET_TOKEN";
        let extra_name = "DEVX_TEST_EXTRA_VAR";
        // SAFETY: no other test reads/writes these process-global names.
        unsafe {
            std::env::set_var(secret_name, "leak-me");
            std::env::set_var(extra_name, "admit-me");
            std::env::set_var("DEVX_CHILD_ENV_EXTRA", extra_name);
        }

        let config = json!({
            "path": "/tmp",
            "command": "sh -c env",
            "port": 19913,
        })
        .to_string();
        process_start(id, &config).expect("process_start failed");
        thread::sleep(Duration::from_millis(300));
        let output = process_output(id, "0").unwrap();

        // SAFETY: matches the set_var calls above; no other test touches these.
        unsafe {
            std::env::remove_var(secret_name);
            std::env::remove_var(extra_name);
            std::env::remove_var("DEVX_CHILD_ENV_EXTRA");
        }
        cleanup(id);

        assert!(output.contains("PORT=19913"), "PORT did not survive: {output}");
        assert!(!output.contains(secret_name), "secret leaked into child env: {output}");
        assert!(output.contains(extra_name), "opt-out extra was not re-admitted: {output}");
    }
}
