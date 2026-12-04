// Modül sahipliği: term.rs ve types.rs ortak sözleşmedir; komut kaydı yalnızca bu dosyada yapılır.
mod external_edit;
mod forward;
mod fs_local;
mod local;
mod profiles;
mod secrets;
mod session_log;
mod sftp;
mod ssh;
mod sshconfig;
mod stats;
mod term;
mod types;
mod vault;

/// Paket yöneticisiyle kurulan dağıtımlarda (Arch PKGBUILD bu işaret dosyasını kurar) uygulama içi
/// güncelleme kapalıdır: .deb tabanlı güncelleme orada kurulamaz, güncellemeyi pacman yapar.
#[tauri::command]
fn updates_managed_externally() -> bool {
    cfg!(target_os = "linux") && std::path::Path::new("/usr/share/xaxa-terminal/package-manager").exists()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .manage(term::Terminals::default())
        .manage(ssh::SshState::default())
        .manage(sftp::SftpState::default())
        .manage(forward::ForwardState::default())
        .manage(stats::StatsState::default())
        .manage(external_edit::EditState::default())
        .setup(|app| {
            vault::init(app.handle())?;
            external_edit::cleanup(app.handle());
            sftp::clean_drag_cache(app.handle());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            updates_managed_externally,
            term::term_write,
            term::term_resize,
            term::term_close,
            local::local_shells,
            local::local_open,
            vault::vault_status,
            vault::vault_create,
            vault::vault_unlock,
            vault::vault_lock,
            vault::vault_change_password,
            vault::vault_reset,
            vault::vault_export,
            vault::vault_import,
            vault::snippets_get,
            vault::snippets_set,
            vault::set_content_protection,
            profiles::profiles_list,
            profiles::profile_save,
            profiles::profile_delete,
            profiles::secret_set,
            profiles::secret_clear,
            fs_local::fs_home,
            fs_local::fs_list,
            ssh::ssh_connect,
            ssh::ssh_trust_host_key,
            ssh::ssh_disconnect,
            ssh::ssh_auth_respond,
            ssh::ssh_auth_cancel,
            session_log::session_log_start,
            session_log::session_log_stop,
            vault::known_hosts_list,
            vault::known_hosts_remove,
            ssh::ssh_open_shell,
            sftp::sftp_home,
            sftp::sftp_list,
            sftp::sftp_mkdir,
            sftp::sftp_rename,
            sftp::sftp_remove,
            sftp::sftp_chmod,
            sftp::sftp_read_text,
            sftp::sftp_write_text,
            sftp::sftp_download,
            sftp::sftp_drag_prepare,
            sftp::sftp_drag_start,
            sftp::sftp_upload,
            sftp::transfer_cancel,
            sftp::transfer_pause,
            sftp::transfer_discard,
            sftp::transfer_set_limits,
            forward::forward_start,
            forward::forward_stop,
            forward::forward_list,
            sshconfig::ssh_config_hosts,
            stats::ssh_stats,
            external_edit::external_edit_open,
            external_edit::external_edit_local,
            external_edit::external_edit_stop,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
