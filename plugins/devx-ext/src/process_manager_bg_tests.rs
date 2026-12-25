//! Background-shell mode (the coder's BashStart/BashOutput/BashInput/BashKill
//! tools, plugins/devx/functions/tools/bg_process.ts): own process group, no
//! PORT, partial lines, raw stdin, exit codes, an unread cursor, prefix-scoped
//! limits/list/stop and a reaper for idle or over-age processes.
use super::*;
use serde_json::Value;
use std::thread;
use std::time::{Duration, Instant};

fn script(name: &str, body: &str) -> String {
    let dir = std::env::temp_dir().join(format!("devx-bg-test-{}-{name}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("s.sh");
    std::fs::write(&path, body).unwrap();
    path.to_string_lossy().to_string()
}

fn start_bg(id: &str, body: &str, extra: Value) -> Result<String, Box<dyn Error>> {
    let mut cfg = json!({
        "path": "/tmp",
        "command": format!("sh {}", script(id.replace(':', "_").as_str(), body)),
        "process_group": true,
        "partial_lines": true,
        "raw_stdin": true,
        "label": "test",
    });
    if let (Some(c), Some(e)) = (cfg.as_object_mut(), extra.as_object()) {
        for (k, v) in e {
            c.insert(k.clone(), v.clone());
        }
    }
    process_start(id, &cfg.to_string())
}

fn read(id: &str) -> Value {
    serde_json::from_str(&process_output(id, "unread").unwrap()).unwrap()
}

fn text_of(v: &Value) -> String {
    let mut s = String::new();
    for l in v["lines"].as_array().unwrap() {
        s.push_str(l["text"].as_str().unwrap());
        if l["nl"].as_bool().unwrap_or(true) {
            s.push('\n');
        }
    }
    s
}

/// Reads until the process has exited and both pipes hit EOF.
fn read_to_end(id: &str) -> (String, Value) {
    let deadline = Instant::now() + Duration::from_secs(5);
    let mut all = String::new();
    loop {
        let v = read(id);
        all.push_str(&text_of(&v));
        if v["output_done"].as_bool() == Some(true) && !v["exit_code"].is_null() {
            return (all, v);
        }
        assert!(Instant::now() < deadline, "process {id} never finished: {v}");
        thread::sleep(Duration::from_millis(20));
    }
}

fn alive(pid: i32) -> bool {
    unsafe { libc::kill(pid, 0) == 0 }
}

fn wait_dead(pid: i32) -> bool {
    let deadline = Instant::now() + Duration::from_secs(3);
    while Instant::now() < deadline {
        if !alive(pid) {
            return true;
        }
        thread::sleep(Duration::from_millis(20));
    }
    false
}

fn read_first_line(id: &str) -> String {
    let deadline = Instant::now() + Duration::from_secs(3);
    let mut out = String::new();
    while !out.contains('\n') {
        out.push_str(&text_of(&read(id)));
        assert!(Instant::now() < deadline, "no output from {id}");
        thread::sleep(Duration::from_millis(20));
    }
    out
}

#[test]
fn exit_code_and_complete_output_without_port() {
    let id = "t-bg-exit:a";
    start_bg(id, "echo hi; echo err >&2; echo \"port=${PORT:-unset}\"; exit 3\n", json!({})).unwrap();
    let (out, last) = read_to_end(id);
    assert!(out.contains("hi\n"), "{out}");
    assert!(out.contains("err\n"), "{out}");
    assert!(out.contains("port=unset"), "PORT must not be set without a port: {out}");
    assert_eq!(last["exit_code"].as_i64(), Some(3));
    assert_eq!(last["running"].as_bool(), Some(false));
    // The unread cursor advanced: nothing new on the next read.
    assert_eq!(read(id)["lines"].as_array().unwrap().len(), 0);
    process_stop(id, "").unwrap();
}

#[test]
fn partial_line_prompt_is_visible_and_raw_stdin_answers_it() {
    let id = "t-bg-prompt:a";
    start_bg(id, "printf 'name? '; read x; echo \"hello $x\"\n", json!({})).unwrap();
    let deadline = Instant::now() + Duration::from_secs(3);
    let mut seen = String::new();
    while !seen.contains("name? ") {
        seen.push_str(&text_of(&read(id)));
        assert!(Instant::now() < deadline, "prompt without newline never surfaced: {seen:?}");
        thread::sleep(Duration::from_millis(20));
    }
    process_input(id, "bob\n").unwrap();
    let (out, last) = read_to_end(id);
    assert!(out.contains("hello bob"), "{out}");
    assert_eq!(last["exit_code"].as_i64(), Some(0));
    process_stop(id, "").unwrap();
}

#[test]
fn stop_kills_the_whole_group() {
    let id = "t-bg-stop:a";
    start_bg(id, "sleep 30 &\necho $!\nwait\n", json!({})).unwrap();
    let pid: i32 = read_first_line(id).trim().parse().unwrap();
    assert!(alive(pid));
    process_stop(id, "").unwrap();
    assert!(wait_dead(pid), "grandchild {pid} survived stop");
}

#[test]
fn leader_exit_kills_leftover_jobs() {
    let id = "t-bg-leftover:a";
    start_bg(id, "sleep 30 &\necho $!\n", json!({})).unwrap();
    let (out, last) = read_to_end(id);
    let pid: i32 = out.trim().parse().unwrap();
    assert_eq!(last["exit_code"].as_i64(), Some(0));
    assert!(wait_dead(pid), "background job {pid} outlived its shell");
    process_stop(id, "").unwrap();
}

#[test]
fn prefix_limit_refuses_a_live_process_over_the_cap() {
    let limits = json!({"limits": [{"prefix": "t-bg-lim:", "max": 1}]});
    start_bg("t-bg-lim:a", "sleep 30\n", limits.clone()).unwrap();
    let err = start_bg("t-bg-lim:b", "sleep 30\n", limits.clone()).unwrap_err().to_string();
    assert!(err.contains("limit"), "{err}");
    process_stop("t-bg-lim:a", "").unwrap();
    // An exited process still counts until it is removed: its buffered
    // output is held until read, so exited-but-unread entries cannot pile up.
    start_bg("t-bg-lim:c", "echo out; exit 0\n", limits.clone()).unwrap();
    let deadline = Instant::now() + Duration::from_secs(3);
    loop {
        let s: Value = serde_json::from_str(&process_status("t-bg-lim:c", "").unwrap()).unwrap();
        if !s["exit_code"].is_null() {
            break;
        }
        assert!(Instant::now() < deadline);
        thread::sleep(Duration::from_millis(20));
    }
    let err = start_bg("t-bg-lim:d", "sleep 30\n", limits.clone()).unwrap_err().to_string();
    assert!(err.contains("limit"), "an exited, unread process must take a slot: {err}");
    process_stop("t-bg-lim:c", "").unwrap();
    start_bg("t-bg-lim:d", "sleep 30\n", limits).unwrap();
    process_stop("t-bg-lim:d", "").unwrap();
}

#[test]
fn shared_limit_refuses_without_revealing_counts() {
    let limits = json!({"limits": [{"prefix": "t-bg-shared:", "max": 1, "shared": true}]});
    start_bg("t-bg-shared:a", "sleep 30\n", limits.clone()).unwrap();
    let err = start_bg("t-bg-shared:b", "sleep 30\n", limits).unwrap_err().to_string();
    assert_eq!(err, "too many background processes on this server; try again later");
    process_stop("t-bg-shared:a", "").unwrap();
}

#[test]
fn fully_read_exited_processes_are_reaped_after_a_grace() {
    let id = "t-bg-finished:a";
    let other = "t-bg-finished:unread";
    start_bg(id, "echo done\n", json!({"idle_timeout_ms": 3_600_000})).unwrap();
    start_bg(other, "echo done\n", json!({"idle_timeout_ms": 3_600_000})).unwrap();
    read_to_end(id);
    // Exited too, but its output is still unread.
    let deadline = Instant::now() + Duration::from_secs(3);
    loop {
        let s: Value = serde_json::from_str(&process_status(other, "").unwrap()).unwrap();
        if !s["exit_code"].is_null() && s["output_done"].as_bool() == Some(true) {
            break;
        }
        assert!(Instant::now() < deadline);
        thread::sleep(Duration::from_millis(20));
    }
    // Within the grace it stays, so a reader can still fetch the exit code.
    reap_expired(now_ms());
    let listed: Value = serde_json::from_str(&process_list("t-bg-finished:", "").unwrap()).unwrap();
    assert_eq!(listed["processes"].as_array().unwrap().len(), 2, "{listed}");
    reap_expired(now_ms() + FINISHED_GRACE_MS + 1_000);
    let listed: Value = serde_json::from_str(&process_list("t-bg-finished:", "").unwrap()).unwrap();
    let ids: Vec<&str> = listed["processes"].as_array().unwrap().iter().map(|p| p["id"].as_str().unwrap()).collect();
    assert_eq!(ids, vec![other], "only the fully-read one is reaped");
    process_stop(other, "").unwrap();
}

#[test]
fn output_is_capped_in_bytes() {
    let id = "t-bg-bytes:a";
    start_bg(
        id,
        "i=0; while [ $i -lt 100 ]; do printf '%01000d\\n' $i; i=$((i+1)); done\n",
        json!({"partial_lines": false, "max_buffer_bytes": 10_000}),
    )
    .unwrap();
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let s: Value = serde_json::from_str(&process_status(id, "").unwrap()).unwrap();
        if !s["exit_code"].is_null() && s["output_done"].as_bool() == Some(true) {
            break;
        }
        assert!(Instant::now() < deadline);
        thread::sleep(Duration::from_millis(20));
    }
    let v = read(id);
    let lines = v["lines"].as_array().unwrap();
    let bytes: usize = lines.iter().map(|l| l["text"].as_str().unwrap().len()).sum();
    assert!(bytes <= 10_000, "kept {bytes} bytes");
    assert_eq!(lines.len() as u64 + v["dropped"].as_u64().unwrap(), 100, "every line is either kept or counted");
    process_stop(id, "").unwrap();
}

#[test]
fn dropped_counts_lines_lost_from_either_stream() {
    // One early stderr line, then a flood on stdout: the eviction must be
    // counted although the oldest line returned is not the oldest one lost.
    let id = "t-bg-drop2:a";
    start_bg(
        id,
        "echo first >&2; i=0; while [ $i -lt 3000 ]; do echo line$i; i=$((i+1)); done\n",
        json!({"partial_lines": false}),
    )
    .unwrap();
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        let s: Value = serde_json::from_str(&process_status(id, "").unwrap()).unwrap();
        if !s["exit_code"].is_null() && s["output_done"].as_bool() == Some(true) {
            break;
        }
        assert!(Instant::now() < deadline);
        thread::sleep(Duration::from_millis(20));
    }
    let v = read(id);
    let kept = v["lines"].as_array().unwrap().len() as u64;
    assert_eq!(kept + v["dropped"].as_u64().unwrap(), 3001, "{} kept, {} dropped", kept, v["dropped"]);
    process_stop(id, "").unwrap();
}

#[test]
fn input_to_a_process_that_does_not_read_returns_instead_of_blocking() {
    let id = "t-bg-stdin:a";
    start_bg(id, "sleep 10\n", json!({})).unwrap();
    let big = "x".repeat(300_000);
    let t0 = Instant::now();
    let err = process_input(id, &big).unwrap_err().to_string();
    let took = t0.elapsed();
    assert!(err.contains("not reading input"), "{err}");
    assert!(took < Duration::from_secs(4), "blocked for {took:?}");
    // While that write is pending, a further input is refused, not queued.
    let err = process_input(id, "y\n").unwrap_err().to_string();
    assert!(err.contains("not reading input"), "{err}");
    process_stop(id, "").unwrap();
}

#[test]
fn a_concurrent_start_of_the_same_id_kills_the_process_it_replaces() {
    let id = "t-bg-same:a";
    let path = script("same", "sleep 30\n");
    let cfg = json!({"path": "/tmp", "command": format!("sh {path}"), "process_group": true}).to_string();
    let handles: Vec<_> = (0..6)
        .map(|_| {
            let cfg = cfg.clone();
            thread::spawn(move || {
                let r: Value = serde_json::from_str(&process_start(id, &cfg).unwrap()).unwrap();
                r["pid"].as_i64().unwrap() as i32
            })
        })
        .collect();
    let pids: Vec<i32> = handles.into_iter().map(|h| h.join().unwrap()).collect();
    let listed: Value = serde_json::from_str(&process_list(id, "").unwrap()).unwrap();
    let kept = listed["processes"][0]["pid"].as_i64().unwrap() as i32;
    for pid in pids.iter().filter(|&&p| p != kept) {
        assert!(wait_dead(*pid), "replaced process {pid} still running");
    }
    assert!(alive(kept));
    process_stop(id, "").unwrap();
}

#[test]
fn a_leader_reaped_elsewhere_reads_as_exited_and_its_group_is_left_alone() {
    let id = "t-bg-reaped:a";
    let started: Value = serde_json::from_str(&start_bg(id, "exit 0\n", json!({})).unwrap()).unwrap();
    let pid = started["pid"].as_i64().unwrap() as i32;
    // Reap the leader behind the process manager's back.
    let mut status = 0;
    assert_eq!(unsafe { libc::waitpid(pid, &mut status, 0) }, pid);
    assert_eq!(leader_state(pid as u32), Leader::Gone);
    let (_, last) = read_to_end(id);
    assert_eq!(last["exit_code"].as_i64(), Some(-1), "an exit whose status was lost");
    process_stop(id, "").unwrap();
}

#[test]
fn list_and_stop_prefix_are_scoped_to_the_prefix() {
    start_bg("t-bg-scope:s1:a", "sleep 30\n", json!({"label": "one"})).unwrap();
    start_bg("t-bg-scope:s1:b", "sleep 30\n", json!({})).unwrap();
    start_bg("t-bg-scope:s2:a", "sleep 30\n", json!({})).unwrap();
    let listed: Value = serde_json::from_str(&process_list("t-bg-scope:s1:", "").unwrap()).unwrap();
    let ids: Vec<&str> = listed["processes"].as_array().unwrap().iter().map(|p| p["id"].as_str().unwrap()).collect();
    assert_eq!(ids.len(), 2, "{listed}");
    assert!(ids.contains(&"t-bg-scope:s1:a") && ids.contains(&"t-bg-scope:s1:b"));
    assert!(listed["processes"].as_array().unwrap().iter().any(|p| p["label"] == "one"));
    let stopped: Value = serde_json::from_str(&process_stop_prefix("t-bg-scope:s1:", "").unwrap()).unwrap();
    assert_eq!(stopped["stopped"].as_u64(), Some(2));
    let rest: Value = serde_json::from_str(&process_list("t-bg-scope:", "").unwrap()).unwrap();
    assert_eq!(rest["processes"].as_array().unwrap().len(), 1);
    assert!(process_stop_prefix("", "").is_err(), "an empty prefix would stop every process");
    process_stop("t-bg-scope:s2:a", "").unwrap();
}

#[test]
fn reaper_stops_idle_and_over_age_processes() {
    start_bg("t-bg-reap:idle", "sleep 30\n", json!({"idle_timeout_ms": 300})).unwrap();
    start_bg("t-bg-reap:age", "sleep 30\n", json!({"max_lifetime_ms": 300})).unwrap();
    start_bg("t-bg-reap:kept", "sleep 30\n", json!({"idle_timeout_ms": 60000})).unwrap();
    let deadline = Instant::now() + Duration::from_secs(4);
    loop {
        let v: Value = serde_json::from_str(&process_list("t-bg-reap:", "").unwrap()).unwrap();
        let ids: Vec<String> =
            v["processes"].as_array().unwrap().iter().map(|p| p["id"].as_str().unwrap().to_string()).collect();
        if ids == vec!["t-bg-reap:kept".to_string()] {
            break;
        }
        assert!(Instant::now() < deadline, "reaper did not stop idle/over-age processes: {ids:?}");
        thread::sleep(Duration::from_millis(100));
    }
    process_stop("t-bg-reap:kept", "").unwrap();
}

#[test]
fn dropped_lines_are_counted() {
    let id = "t-bg-drop:a";
    start_bg(
        id,
        "i=0; while [ $i -lt 2500 ]; do echo line$i; i=$((i+1)); done\n",
        json!({"partial_lines": false}),
    )
    .unwrap();
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let s: Value = serde_json::from_str(&process_status(id, "").unwrap()).unwrap();
        if !s["exit_code"].is_null() && s["output_done"].as_bool() == Some(true) {
            break;
        }
        assert!(Instant::now() < deadline);
        thread::sleep(Duration::from_millis(20));
    }
    let v = read(id);
    assert_eq!(v["dropped"].as_u64(), Some(500), "{}", v["dropped"]);
    assert_eq!(v["lines"].as_array().unwrap().len(), 2000);
    assert_eq!(v["lines"][0]["text"], "line500");
    process_stop(id, "").unwrap();
}
