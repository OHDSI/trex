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
    // An exited process does not count.
    process_stop("t-bg-lim:a", "").unwrap();
    start_bg("t-bg-lim:c", "exit 0\n", limits.clone()).unwrap();
    read_to_end("t-bg-lim:c");
    start_bg("t-bg-lim:d", "sleep 30\n", limits).unwrap();
    process_stop("t-bg-lim:c", "").unwrap();
    process_stop("t-bg-lim:d", "").unwrap();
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
        "i=0; while [ $i -lt 1500 ]; do echo line$i; i=$((i+1)); done\n",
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
    assert_eq!(v["lines"].as_array().unwrap().len(), 1000);
    assert_eq!(v["lines"][0]["text"], "line500");
    process_stop(id, "").unwrap();
}
