//! Long file operations that are not transfers (recursive delete, chmod, renames that copy): cancel and progress.
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::{AppHandle, Emitter};
use tokio::sync::watch;

use crate::types::CmdResult;

pub(crate) const CANCELLED: &str = "err.sftp.cancelled";

static RUNNING: LazyLock<Mutex<HashMap<String, watch::Sender<bool>>>> =
    LazyLock::new(Mutex::default);

/// One running operation. `id` comes from the UI; without one it can be neither cancelled nor followed.
pub(crate) struct Op {
    app: Option<AppHandle>,
    id: Option<String>,
    cancel: watch::Sender<bool>,
    done: AtomicU64,
    last: Mutex<Instant>,
}

#[derive(Serialize, Clone)]
struct OpProgress<'a> {
    id: &'a str,
    done: u64,
}

impl Op {
    pub(crate) fn begin(app: &AppHandle, id: Option<String>) -> Arc<Op> {
        let cancel = watch::channel(false).0;
        if let Some(id) = &id {
            RUNNING.lock().unwrap().insert(id.clone(), cancel.clone());
        }
        Arc::new(Op {
            app: Some(app.clone()),
            id,
            cancel,
            done: AtomicU64::new(0),
            last: Mutex::new(Instant::now()),
        })
    }

    /// Reports to nobody and is never cancelled.
    pub(crate) fn silent() -> Op {
        Op {
            app: None,
            id: None,
            cancel: watch::channel(false).0,
            done: AtomicU64::new(0),
            last: Mutex::new(Instant::now()),
        }
    }

    pub(crate) fn cancel_signal(&self) -> &watch::Sender<bool> {
        &self.cancel
    }

    /// Runs `work` until it ends or the operation is cancelled (`work` is dropped then).
    pub(crate) async fn until_cancelled<T>(
        &self,
        work: impl Future<Output = CmdResult<T>>,
    ) -> CmdResult<T> {
        let mut cancelled = self.cancel.subscribe();
        tokio::select! {
            biased;
            _ = cancelled.wait_for(|c| *c) => Err(CANCELLED.into()),
            result = work => result,
        }
    }

    pub(crate) fn step(&self) {
        self.add(1);
    }

    /// `count` more entries are done; the UI hears about it at most five times a second.
    pub(crate) fn add(&self, count: usize) {
        let done = self.done.fetch_add(count as u64, Ordering::Relaxed) + count as u64;
        let (Some(app), Some(id)) = (&self.app, &self.id) else {
            return;
        };
        let mut last = self.last.lock().unwrap();
        if last.elapsed() >= Duration::from_millis(200) {
            *last = Instant::now();
            let _ = app.emit("op-progress", OpProgress { id, done });
        }
    }
}

impl Drop for Op {
    fn drop(&mut self) {
        if let Some(id) = &self.id {
            RUNNING.lock().unwrap().remove(id);
        }
    }
}

/// Entries an operation left undone while the rest was done: `key` with the count, the first names and the first reason.
pub(crate) fn partial(key: &str, failed: &[(String, String)], root: &str) -> CmdResult<()> {
    let Some((_, first)) = failed.first() else {
        return Ok(());
    };
    let error = crate::sftp::skipped_err(key, failed, &[root]);
    let (key, params) = error.split_once('|').unwrap_or((&error, "{}"));
    let mut params: serde_json::Map<String, serde_json::Value> =
        serde_json::from_str(params).unwrap_or_default();
    params.insert("error".into(), first.as_str().into());
    Err(format!("{key}|{}", serde_json::Value::Object(params)))
}

/// Stops a running operation; its command returns `err.sftp.cancelled`. Unknown ids (already finished) are ignored.
#[tauri::command]
pub fn op_cancel(id: String) {
    if let Some(cancel) = RUNNING.lock().unwrap().get(&id) {
        cancel.send_replace(true);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_cancelled_operation_stops_waiting() {
        let op = Op::silent();
        assert_eq!(op.until_cancelled(async { Ok(1) }).await, Ok(1));
        op.cancel_signal().send_replace(true);
        let stuck = op.until_cancelled(std::future::pending::<CmdResult<()>>());
        assert_eq!(stuck.await.unwrap_err(), CANCELLED);
    }

    #[test]
    fn partial_results_name_the_entries_and_the_first_reason() {
        assert_eq!(partial("err.fs.removePartial", &[], "/d"), Ok(()));
        let failed = [
            ("/d/a/x".to_string(), "err.fs.denied".to_string()),
            ("/d/y".to_string(), "err.fs.notFound".to_string()),
        ];
        let e = partial("err.fs.removePartial", &failed, "/d").unwrap_err();
        let (key, params) = e.split_once('|').unwrap();
        let params: serde_json::Value = serde_json::from_str(params).unwrap();
        assert_eq!(key, "err.fs.removePartial");
        assert_eq!(params["count"], "2");
        assert_eq!(params["names"], "x, y");
        assert_eq!(params["error"], "err.fs.denied");
    }
}
