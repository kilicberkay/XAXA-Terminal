//! The AI agent broker's tools against the in-process server. They run without a listener, so a call that needs the
//! user's approval is denied at once.
use std::sync::atomic::Ordering;

use super::server::{CLOSED_BY_CLIENT, Gate, GateAt};
use super::*;
use crate::agent_broker::AgentBroker;
use crate::agent_broker::tools::dispatch_tool;
use crate::profiles::AiAccessPolicy;

fn broker() -> tauri::State<'static, AgentBroker> {
    app().state()
}

async fn call(tool: &str, args: Value) -> CmdResult<Value> {
    dispatch_tool(app(), &broker(), "e2e", tool, &args).await
}

/// A trusted server with a saved profile that the broker can log in to without questions.
async fn target(opts: Opts, policy: AiAccessPolicy) -> (Backend, String) {
    let b = in_process(opts).await;
    let id = save_profile(&b, None, Some(&b.key));
    set_access(&id, policy);
    disconnect(&connect_ok(&key_req(&b, &b.key, None)).await).await;
    (b, id)
}

fn set_access(id: &str, policy: AiAccessPolicy) {
    let mut p = profiles::get(id).unwrap();
    p.ai_access = Some(policy);
    profiles::profile_save(p, None).unwrap();
}

async fn open_tab(b: &Backend, id: &str) -> String {
    let mut r = key_req(b, &b.key, None);
    r["profileId"] = id.into();
    connect_ok(&r).await
}

fn root(b: &Backend) -> &std::path::Path {
    &b.server.as_ref().unwrap().root
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn broker_write_keeps_an_undo_copy_of_every_file() {
    let (b, id) = target(Opts::default(), AiAccessPolicy::Session).await;
    let old = "\u{feff}a=1\r\nb=2\r\n";
    for name in ["one.conf", "two.conf"] {
        std::fs::write(root(&b).join(name), old).unwrap();
        let path = format!("/{name}");
        let read = call("read_file", json!({"target": id, "path": path}))
            .await
            .unwrap();
        assert_eq!(read["eol"], "crlf");
        let patch = json!({"oldText": "a=1\nb=2", "newText": "a=9\nb=2"});
        let reply = call(
            "write_file",
            json!({"target": id, "path": path, "patch": patch}),
        )
        .await
        .unwrap();
        let now = std::fs::read_to_string(root(&b).join(name)).unwrap();
        assert_eq!(now, "\u{feff}a=9\r\nb=2\r\n");

        let version_id = reply["versionSnapshotId"].as_str().expect("undo copy");
        let version = vault::versions::versions_get(version_id.into())
            .await
            .unwrap();
        assert_eq!((version.before.as_str(), version.meta.bom), (old, true));
        let history = serde_json::to_value(vault::history_get().await.unwrap()).unwrap();
        let entry = history
            .as_array()
            .unwrap()
            .iter()
            .find(|e| e["restore"]["versionId"] == version_id)
            .expect("history entry");
        assert_eq!(
            (&entry["type"], &entry["label"]),
            (&json!("file.edit"), &json!(name))
        );
        assert_eq!(entry["target"], format!("{}@{}:{path}", b.user, b.host));
    }
    // The activity names the profile, not the id the agent typed
    assert_eq!(broker().status().recent[0].target, format!("e2e {id}"));
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn broker_exec_reads_a_mutating_command_to_its_end() {
    let (b, id) = target(Opts::default(), AiAccessPolicy::Session).await;
    let big = "0123456789abcde\n".repeat(64 * 1024);
    std::fs::write(root(&b).join("big.txt"), &big).unwrap();
    let run = async |command: &str| {
        call("exec", json!({"target": id, "command": command}))
            .await
            .unwrap()
    };
    let r = run("cat big.txt; touch done.txt").await;
    assert_eq!((&r["exitCode"], &r["truncated"]), (&json!(0), &json!(true)));
    assert_eq!(r["stoppedEarly"], false);
    let r = run("cat big.txt").await;
    assert_eq!(
        (&r["stoppedEarly"], &r["exitCode"]),
        (&json!(true), &Value::Null)
    );
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn broker_exec_reports_a_refused_lost_or_unfinished_command() {
    let (b, id) = target(Opts::default(), AiAccessPolicy::Session).await;
    let run = |command: &'static str| {
        let id = id.clone();
        async move {
            call(
                "exec",
                json!({"target": id, "command": command, "timeoutSecs": 1}),
            )
            .await
        }
    };
    // The test server refuses a checksum that is not wrapped in `sh -c`
    let e = run("sha256sum -- /x").await.unwrap_err();
    assert!(e.contains("refused to run"), "{e}");

    let r = run("sleep 2").await.unwrap();
    assert_eq!(r["timedOut"], true);
    assert!(r["note"].as_str().unwrap().contains("still be running"));

    let args = json!({"target": id, "command": "sleep 2", "timeoutSecs": 20});
    let call = tokio::spawn(async move { call("exec", args).await });
    tokio::time::sleep(Duration::from_millis(500)).await;
    b.server.as_ref().unwrap().kick().await;
    let e = call.await.unwrap().unwrap_err();
    assert!(e.contains("connection ended"), "{e}");
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn broker_tunnel_holds_its_connection_and_leaves_the_list_when_stopped() {
    let echo = echo_server().await;
    let (_b, id) = target(Opts::default(), AiAccessPolicy::Session).await;
    let args = json!({"action": "open", "target": id, "remotePort": echo.port()});
    let t = call("tunnel", args).await.unwrap()["tunnel"].clone();
    let list = serde_json::to_value(forward::forward_list(app().state()).unwrap()).unwrap();
    let row = list
        .as_array()
        .unwrap()
        .iter()
        .find(|f| f["id"] == t["id"])
        .unwrap();
    let conn_id = row["connId"].as_str().unwrap().to_owned();

    // Evicted, but the tunnel still uses it
    broker().pool().evict(app(), &id, &conn_id);
    assert_eq!(broker().pool().sweep_expired(app()).await, 0);
    let port = t["localPort"].as_u64().unwrap() as u16;
    let mut s = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    echo_round_trip(&mut s, b"through the tunnel").await;

    let listed = |id: &Value| broker().list_tunnels().iter().any(|x| *id == x.id.as_str());
    assert!(listed(&t["id"]));
    let fwd = t["id"].as_str().unwrap().to_owned();
    forward::forward_stop(app().state(), fwd).await.unwrap();
    assert!(!listed(&t["id"]));
    assert_eq!(broker().pool().sweep_expired(app()).await, 1);
    assert!(app().state::<SshState>().handle(&conn_id).is_err());
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn broker_follows_an_edited_profile_to_its_new_server() {
    let (a, id) = target(Opts::default(), AiAccessPolicy::Session).await;
    let (b, _) = target(Opts::default(), AiAccessPolicy::Session).await;
    let edit = |to: &Backend| {
        let mut p = profiles::get(&id).unwrap();
        p.port = to.port;
        profiles::profile_save(p, None).unwrap();
    };
    let run = async || {
        let r = call("exec", json!({"target": id, "command": "pwd"}))
            .await
            .unwrap();
        let dir = r["stdout"].as_str().unwrap().trim().to_owned();
        (std::path::PathBuf::from(dir), r["reusedTab"] == true)
    };
    let dir = |b: &Backend| std::fs::canonicalize(root(b)).unwrap();
    // The pooled connection (used again, but never taken for a tab), then a tab
    assert_eq!(run().await, (dir(&a), false));
    assert_eq!(run().await, (dir(&a), false));
    edit(&b);
    assert_eq!(run().await, (dir(&b), false));
    let tab = open_tab(&b, &id).await;
    assert_eq!(run().await, (dir(&b), true));
    edit(&a);
    assert_eq!(run().await, (dir(&a), false));
    disconnect(&tab).await;
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn broker_uses_its_own_connection_when_a_tab_has_no_channel_left() {
    for (tool, args) in [
        ("exec", json!({"command": "pwd"})),
        ("list_files", json!({"path": "/"})),
    ] {
        let opts = Opts {
            session_channels: Some(1),
            ..Opts::default()
        };
        let (b, id) = target(opts, AiAccessPolicy::Session).await;
        let tab = open_tab(&b, &id).await;
        let _shell = open_shell(&tab).await;
        let mut args = args;
        args["target"] = id.clone().into();
        call(tool, args.clone()).await.unwrap();
        // That connection's only channel is used up as well: it is replaced, not mistaken for a tab
        disconnect(&tab).await;
        call("exec", json!({"target": id, "command": "pwd"}))
            .await
            .unwrap();
    }
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn broker_does_not_replace_a_file_that_appeared_meanwhile() {
    let gate = Gate::new(GateAt::Offset(0));
    let opts = Opts {
        gate: Some(gate.clone()),
        ..Opts::default()
    };
    let (b, id) = target(opts, AiAccessPolicy::Session).await;
    let args = json!({"target": id, "path": "/new.txt", "content": "from the agent"});
    let write = tokio::spawn(async move { call("write_file", args).await });
    tokio::time::timeout(WAIT, gate.stalled.notified())
        .await
        .unwrap();
    std::fs::write(root(&b).join("new.txt"), "from someone else").unwrap();
    gate.open.close();
    assert_eq!(write.await.unwrap().unwrap_err(), "err.editor.conflict");
    let names: Vec<_> = std::fs::read_dir(root(&b))
        .unwrap()
        .map(|e| e.unwrap().file_name())
        .collect();
    assert_eq!(names, ["new.txt"]);
    let left = std::fs::read_to_string(root(&b).join("new.txt")).unwrap();
    assert_eq!(left, "from someone else");
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn broker_kill_lets_a_file_write_finish_on_its_own_connection() {
    // Not reached by reading the short file, only by the second part of the long new text
    let gate = Gate::new(GateAt::Offset(1000));
    let opts = Opts {
        gate: Some(gate.clone()),
        ..Opts::default()
    };
    let (b, id) = target(opts, AiAccessPolicy::Session).await;
    std::fs::write(root(&b).join("a.txt"), "old").unwrap();
    let new = "new\n".repeat(200_000);
    let args = json!({"target": id, "path": "/a.txt", "content": new});
    let write = tokio::spawn(async move { call("write_file", args).await });
    tokio::time::timeout(WAIT, gate.stalled.notified())
        .await
        .unwrap();
    broker().kill_all(app());
    assert_eq!(write.await.unwrap().unwrap_err(), "err.broker.denied");
    tokio::time::sleep(Duration::from_millis(300)).await;
    gate.open.close();
    wait_until("file written", || {
        std::fs::read_to_string(root(&b).join("a.txt")).unwrap() == new
    })
    .await;
    // The undo copy was kept before the write
    let start = std::time::Instant::now();
    loop {
        let history = serde_json::to_value(vault::history_get().await.unwrap()).unwrap();
        if history
            .as_array()
            .unwrap()
            .iter()
            .any(|e| e["label"] == "a.txt" && e["restore"]["kind"] == "fileVersion")
        {
            break;
        }
        assert!(start.elapsed() < WAIT, "history entry");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn broker_reads_before_asking_only_where_reading_is_allowed() {
    let (b, id) = target(Opts::default(), AiAccessPolicy::ReadOnly).await;
    std::fs::write(root(&b).join("a.txt"), "text").unwrap();
    let patch = json!({"oldText": "missing", "newText": "x"});
    let args = json!({"target": id, "path": "/a.txt", "patch": patch});
    let e = call("write_file", args.clone()).await.unwrap_err();
    assert!(e.contains("not found in remote file"), "{e}");
    set_access(&id, AiAccessPolicy::Ask);
    assert_eq!(
        call("write_file", args).await.unwrap_err(),
        "err.broker.denied"
    );
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn broker_asks_for_a_link_to_a_sensitive_file() {
    let (b, id) = target(Opts::default(), AiAccessPolicy::Session).await;
    let etc = root(&b).join("etc");
    std::fs::create_dir_all(etc.join("sudoers.d")).unwrap();
    std::fs::write(etc.join("sudoers"), "old").unwrap();
    std::os::unix::fs::symlink(etc.join("sudoers"), root(&b).join("notes.txt")).unwrap();
    std::os::unix::fs::symlink(etc.join("sudoers.d"), root(&b).join("notes")).unwrap();
    // The session policy writes harmless files without asking
    for (path, result) in [
        ("/plain.txt", Ok(())),
        ("/notes.txt", Err("err.broker.denied".to_string())),
        ("/notes/new", Err("err.broker.denied".to_string())),
    ] {
        let args = json!({"target": id, "path": path, "content": "new"});
        assert_eq!(call("write_file", args).await.map(drop), result, "{path}");
    }
    assert_eq!(std::fs::read_to_string(etc.join("sudoers")).unwrap(), "old");
    assert!(!etc.join("sudoers.d/new").exists());
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "e2e: needs a display (DISPLAY); cargo test --lib e2e -- --ignored"]
async fn broker_kill_ends_a_running_command_and_closes_its_channel() {
    let (b, id) = target(Opts::default(), AiAccessPolicy::Session).await;
    let tab = open_tab(&b, &id).await;
    let closed = CLOSED_BY_CLIENT.load(Ordering::SeqCst);
    let start = std::time::Instant::now();
    let args = json!({"target": id, "command": "sleep 4"});
    let run = tokio::spawn(async move { call("exec", args).await });
    tokio::time::sleep(Duration::from_millis(500)).await;
    broker().kill_all(app());
    assert_eq!(run.await.unwrap().unwrap_err(), "err.broker.denied");
    wait_until("channel closed", || {
        CLOSED_BY_CLIENT.load(Ordering::SeqCst) > closed
    })
    .await;
    // Before the command itself ended, and the user's tab is untouched
    assert!(start.elapsed() < Duration::from_secs(3));
    assert!(app().state::<SshState>().handle(&tab).is_ok());
    disconnect(&tab).await;
}
