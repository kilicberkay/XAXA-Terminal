//! KDE's "extract here" drop, the one Ark uses: the drag carries no files, only a D-Bus address. Dolphin and the
//! Plasma desktop (KIO's `DropJob`) call it back with the folder the user dropped on, so the items download straight
//! into that folder. Other desktops never tell the source where a drop landed; they keep the drag of downloaded copies.

use crate::types::CmdResult;
use gtk::prelude::*;
use gtk::{gio, glib};
use std::{
    cell::{Cell, RefCell},
    path::{Path, PathBuf},
    rc::Rc,
    time::Duration,
};
use tauri::Window;
use tokio::sync::oneshot;

const SERVICE_MIME: &str = "application/x-kde-ark-dndextract-service";
const PATH_MIME: &str = "application/x-kde-ark-dndextract-path";
const INTERFACE: &str = "org.kde.ark.DndExtract";
const INTERFACE_XML: &str = r#"<node><interface name="org.kde.ark.DndExtract"><method name="extractSelectedFilesTo"><arg name="localPath" type="s" direction="in"/></method></interface></node>"#;
/// The target's D-Bus call may arrive after the drag itself has ended.
const CALL_GRACE: Duration = Duration::from_secs(5);

const DRAG_ICON: &[u8] = include_bytes!("../../icons/32x32.png");

/// Whether the desktop's file manager reports the drop folder (`XDG_CURRENT_DESKTOP`, a colon-separated list).
pub fn supported(current_desktop: &str) -> bool {
    current_desktop
        .split(':')
        .any(|d| d.eq_ignore_ascii_case("KDE"))
}

/// The local folder behind the target's argument: a plain path, or a `file:` / `desktop:` URL.
fn drop_folder(dest: &str, desktop: Option<&Path>) -> Option<PathBuf> {
    if dest.starts_with('/') {
        return Some(PathBuf::from(dest));
    }
    if dest.starts_with("file:") {
        return tauri::Url::parse(dest).ok()?.to_file_path().ok();
    }
    let below = tauri::Url::parse(&format!("file://{}", dest.strip_prefix("desktop:")?))
        .ok()?
        .to_file_path()
        .ok()?;
    Some(desktop?.join(below.strip_prefix("/").ok()?))
}

/// Starts a GTK drag of `targets`. `end` runs once when it is over; true if a target took the drop.
pub(crate) fn begin(
    window: &Window,
    targets: &gtk::TargetList,
    data: impl Fn(&gtk::SelectionData) + 'static,
    end: impl FnOnce(bool) + 'static,
) -> CmdResult<()> {
    let widget = window
        .gtk_window()
        .map_err(|e| crate::err!("err.drag.start", error = e))?;
    let data_handler = widget.connect_drag_data_get(move |_, _, selection, _, _| data(selection));
    let event = gtk::current_event();
    let Some(ctx) = widget.drag_begin_with_coordinates(
        targets,
        gtk::gdk::DragAction::COPY,
        1,
        event.as_ref(),
        -1,
        -1,
    ) else {
        widget.disconnect(data_handler);
        return Err(crate::err!("err.drag.start", error = "GTK"));
    };
    let taken = Rc::new(Cell::new(true));
    let failed = taken.clone();
    let failed_handler = widget.connect_drag_failed(move |_, _, _| {
        failed.set(false);
        glib::Propagation::Proceed
    });
    let handlers = Rc::new(RefCell::new(vec![data_handler, failed_handler]));
    let ending = handlers.clone();
    let end = Cell::new(Some(end));
    // drag-failed comes before drag-end
    let end_handler = widget.connect_drag_end(move |widget, _| {
        for id in ending.take() {
            widget.disconnect(id);
        }
        if let Some(end) = end.take() {
            end(taken.get());
        }
    });
    handlers.borrow_mut().push(end_handler);
    let loader = gtk::gdk_pixbuf::PixbufLoader::new();
    if loader.write(DRAG_ICON).is_ok()
        && loader.close().is_ok()
        && let Some(icon) = loader.pixbuf()
    {
        ctx.drag_set_icon_pixbuf(&icon, 0, 0);
    }
    Ok(())
}

/// The D-Bus object a drop target calls; it answers one call and goes away when dropped.
struct Extract {
    conn: gio::DBusConnection,
    id: Option<gio::RegistrationId>,
}

impl Extract {
    fn new(
        conn: &gio::DBusConnection,
        path: &str,
        on_drop: impl Fn(String) + 'static,
    ) -> Result<Self, glib::Error> {
        let info = gio::DBusNodeInfo::for_xml(INTERFACE_XML)?
            .lookup_interface(INTERFACE)
            .expect("the interface is in the XML above");
        let id = conn
            .register_object(path, &info)
            .method_call(move |_, _, _, _, _, params, invocation| {
                // Answered at once: the file manager waits for the reply, not for the download
                invocation.return_value(None);
                if let Some((dest,)) = params.get::<(String,)>() {
                    on_drop(dest);
                }
            })
            .build()?;
        Ok(Self {
            conn: conn.clone(),
            id: Some(id),
        })
    }
}

impl Drop for Extract {
    fn drop(&mut self) {
        if let Some(id) = self.id.take() {
            let _ = self.conn.unregister_object(id);
        }
    }
}

/// Starts the drag on the main thread. The receiver gets the folder the items were dropped on, an error if that is
/// not a local folder, or None if nothing took the drop.
pub fn drag(
    window: &Window,
    desktop: Option<PathBuf>,
) -> CmdResult<oneshot::Receiver<CmdResult<Option<PathBuf>>>> {
    let fail = |e: glib::Error| crate::err!("err.drag.start", error = e);
    let conn = gio::bus_get_sync(gio::BusType::Session, gio::Cancellable::NONE).map_err(fail)?;
    let service = conn
        .unique_name()
        .ok_or_else(|| crate::err!("err.drag.start", error = "D-Bus"))?;
    let path = format!("/com/xaxa/terminal/drag/{}", uuid::Uuid::new_v4().simple());

    let (tx, rx) = oneshot::channel();
    let tx = Rc::new(Cell::new(Some(tx)));
    let reply = tx.clone();
    let object = Extract::new(&conn, &path, move |dest| {
        let folder = drop_folder(&dest, desktop.as_deref()).filter(|p| p.is_dir());
        if let Some(tx) = reply.take() {
            let _ = tx.send(match folder {
                Some(folder) => Ok(Some(folder)),
                None => Err("err.drag.folder".into()),
            });
        }
    })
    .map_err(fail)?;

    let targets = gtk::TargetList::new(&[]);
    for mime in [SERVICE_MIME, PATH_MIME] {
        targets.add(&gtk::gdk::Atom::intern(mime), 0, 0);
    }
    begin(
        window,
        &targets,
        move |selection| {
            let target = selection.target();
            let value = if target.name() == SERVICE_MIME {
                service.as_str()
            } else {
                path.as_str()
            };
            selection.set(&target, 8, value.as_bytes());
        },
        move |taken| {
            let finish = move || {
                drop(object);
                if let Some(tx) = tx.take() {
                    let _ = tx.send(Ok(None));
                }
            };
            if taken {
                glib::timeout_add_local_once(CALL_GRACE, finish);
            } else {
                finish();
            }
        },
    )?;
    Ok(rx)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_kde_reports_the_drop_folder() {
        assert!(supported("KDE"));
        assert!(supported("ubuntu:KDE"));
        for other in ["", "GNOME", "X-Cinnamon", "Hyprland"] {
            assert!(!supported(other), "{other}");
        }
    }

    #[test]
    fn drop_folder_reads_paths_and_local_urls_only() {
        let desktop = Path::new("/home/u/Masaüstü");
        let folder = |dest| drop_folder(dest, Some(desktop));
        assert_eq!(folder("/home/u/a 100%"), Some("/home/u/a 100%".into()));
        assert_eq!(folder("file:///home/u/a%20b"), Some("/home/u/a b".into()));
        assert_eq!(folder("desktop:/"), Some(desktop.into()));
        assert_eq!(
            folder("desktop:/Yeni klasör"),
            Some(desktop.join("Yeni klasör"))
        );
        for remote in ["sftp://host/srv", "trash:/", "relative", ""] {
            assert_eq!(folder(remote), None, "{remote}");
        }
        assert_eq!(drop_folder("desktop:/", None), None);
    }

    /// The call Dolphin and KIO make, over a real session bus.
    #[test]
    fn the_drop_target_can_call_the_object() {
        let ctx = glib::MainContext::new();
        ctx.with_thread_default(|| {
            // No session bus (a bare CI container): nothing to call
            let Ok(conn) = gio::bus_get_sync(gio::BusType::Session, gio::Cancellable::NONE) else {
                return;
            };
            let got = Rc::new(RefCell::new(None));
            let seen = got.clone();
            let path = format!("/com/xaxa/terminal/drag/{}", uuid::Uuid::new_v4().simple());
            let object = Extract::new(&conn, &path, move |dest| {
                *seen.borrow_mut() = Some(dest);
            })
            .unwrap();
            let call = conn.call_future(
                conn.unique_name().as_deref(),
                &path,
                INTERFACE,
                "extractSelectedFilesTo",
                Some(&("/home/u/Masaüstü",).to_variant()),
                None,
                gio::DBusCallFlags::NONE,
                5_000,
            );
            ctx.block_on(call).unwrap();
            assert_eq!(got.take().as_deref(), Some("/home/u/Masaüstü"));
            drop(object);
        })
        .unwrap();
    }
}
