//! Yerel ve SSH terminallerinin ortak kayıt defteri. Uygulayıcılar `TermHandle`'ı gerçekler,
//! `Terminals::insert` ile kaydeder ve süreç/kanal bittiğinde `finished` çağırır.
use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State};

use crate::types::CmdResult;

pub trait TermHandle: Send + Sync {
    fn write(&self, data: &[u8]) -> CmdResult<()>;
    fn resize(&self, cols: u16, rows: u16) -> CmdResult<()>;
    /// Süreci/kanalı sonlandırır; tekrar çağrılması zararsız olmalı.
    fn close(&self);
}

#[derive(Default)]
pub struct Terminals {
    inner: Mutex<HashMap<String, Arc<dyn TermHandle>>>,
}

impl Terminals {
    pub fn new_id() -> String {
        uuid::Uuid::new_v4().to_string()
    }

    pub fn insert(&self, id: String, handle: Arc<dyn TermHandle>) {
        self.inner.lock().unwrap().insert(id, handle);
    }

    fn get(&self, id: &str) -> CmdResult<Arc<dyn TermHandle>> {
        self.inner
            .lock()
            .unwrap()
            .get(id)
            .cloned()
            .ok_or_else(|| "Terminal oturumu bulunamadı".to_string())
    }

    fn remove(&self, id: &str) -> Option<Arc<dyn TermHandle>> {
        self.inner.lock().unwrap().remove(id)
    }
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct TermExit<'a> {
    term_id: &'a str,
    code: Option<i32>,
}

/// Okuyucu görev/iş parçacığı, süreç veya kanal bittiğinde çağırır: kaydı siler ve `term-exit` yayar.
pub fn finished(app: &AppHandle, id: &str, code: Option<i32>) {
    app.state::<Terminals>().remove(id);
    let _ = app.emit("term-exit", TermExit { term_id: id, code });
}

#[tauri::command]
pub fn term_write(terms: State<'_, Terminals>, term_id: String, data: String) -> CmdResult<()> {
    terms.get(&term_id)?.write(data.as_bytes())
}

#[tauri::command]
pub fn term_resize(terms: State<'_, Terminals>, term_id: String, cols: u16, rows: u16) -> CmdResult<()> {
    if cols == 0 || rows == 0 {
        return Ok(());
    }
    terms.get(&term_id)?.resize(cols, rows)
}

#[tauri::command]
pub fn term_close(terms: State<'_, Terminals>, term_id: String) -> CmdResult<()> {
    if let Some(h) = terms.remove(&term_id) {
        h.close();
    }
    Ok(())
}
