//! Oturum kaydı: terminal çıktısını dosyaya yazar. STUB: oturum kaydı ajanı gerçekler.
//! `tee` yerel ve SSH okuyucularından her çıktı parçası için çağrılır; kayıt yoksa maliyeti ihmal edilebilir olmalı.
use crate::types::CmdResult;

pub fn tee(_term_id: &str, _data: &[u8]) {}

/// Terminalin çıktısını `path` dosyasına yazmaya başlar. plain=true ise ANSI kaçış dizileri ayıklanır.
#[tauri::command]
pub fn session_log_start(term_id: String, path: String, plain: bool) -> CmdResult<()> {
    let _ = (term_id, path, plain);
    Err("henüz uygulanmadı".into())
}

#[tauri::command]
pub fn session_log_stop(term_id: String) -> CmdResult<()> {
    let _ = term_id;
    Ok(())
}
