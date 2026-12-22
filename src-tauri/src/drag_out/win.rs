//! Remote items as virtual files (`CFSTR_FILEDESCRIPTORW` + `CFSTR_FILECONTENTS`).
//!
//! The drag starts at once with nothing downloaded. Explorer asks for the data only after the drop,
//! on its own background thread (`IDataObjectAsyncCapability`). The data object lives in the MTA,
//! so those calls run on COM worker threads and may wait for the listing and the downloads without
//! blocking the UI thread, which only holds a proxy for `DoDragDrop`. Each file's contents are a
//! stream that reads the download as it grows (`ReadStream`).
//!
//! A drop on a plain folder in Explorer or on the desktop never gets that far: when the button is
//! released and `win_folder` knows the folder for certain, the drag ends as cancelled for Explorer
//! and the items download straight into it.

use super::{Contents, Item, Listing, win_folder};
use std::{
    ffi::c_void,
    io::Read,
    mem::{ManuallyDrop, size_of},
    sync::{
        Arc, Mutex, OnceLock, PoisonError,
        atomic::{AtomicBool, Ordering},
    },
    time::UNIX_EPOCH,
};
use windows::{
    Win32::{
        Foundation::{
            DRAGDROP_S_CANCEL, DRAGDROP_S_DROP, DRAGDROP_S_USEDEFAULTCURSORS, DV_E_FORMATETC,
            DV_E_LINDEX, E_INVALIDARG, E_NOTIMPL, E_OUTOFMEMORY, ERROR_CANCELLED, FILETIME,
            GlobalFree, OLE_E_ADVISENOTSUPPORTED, POINT, S_FALSE, S_OK, STG_E_ACCESSDENIED,
            STG_E_INVALIDFUNCTION, STG_E_INVALIDPOINTER, STG_E_READFAULT,
        },
        Storage::FileSystem::{FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_NORMAL},
        System::{
            Com::{
                COINIT_MULTITHREADED, CoIncrementMTAUsage, CoInitializeEx, CoUninitialize,
                DATADIR_GET, DVASPECT_CONTENT, FORMATETC, IAdviseSink, IBindCtx, IDataObject,
                IDataObject_Impl, IEnumFORMATETC, IEnumSTATDATA, ISequentialStream_Impl, IStream,
                IStream_Impl, LOCKTYPE, Marshal::CoMarshalInterThreadInterfaceInStream, STATFLAG,
                STATSTG, STGC, STGM_READ, STGMEDIUM, STGMEDIUM_0, STGTY_STREAM, STREAM_SEEK,
                STREAM_SEEK_CUR, STREAM_SEEK_END, STREAM_SEEK_SET,
                StructuredStorage::CoGetInterfaceAndReleaseStream, TYMED_HGLOBAL, TYMED_ISTREAM,
            },
            DataExchange::RegisterClipboardFormatW,
            Memory::{GMEM_MOVEABLE, GlobalAlloc, GlobalLock, GlobalSize, GlobalUnlock},
            Ole::{
                DROPEFFECT, DROPEFFECT_COPY, DROPEFFECT_NONE, DoDragDrop, IDropSource,
                IDropSource_Impl, OleInitialize, OleUninitialize,
            },
            SystemServices::{MK_LBUTTON, MODIFIERKEYS_FLAGS},
        },
        UI::Shell::{
            CFSTR_DROPDESCRIPTION, CFSTR_FILECONTENTS, CFSTR_FILEDESCRIPTORW, DROPDESCRIPTION,
            DROPIMAGE_COPY, FD_ATTRIBUTES, FD_FILESIZE, FD_PROGRESSUI, FD_UNICODE, FD_WRITESTIME,
            FILEDESCRIPTORW, FILEGROUPDESCRIPTORW, IDataObjectAsyncCapability,
            IDataObjectAsyncCapability_Impl, SHCreateDataObject, SHCreateStdEnumFmtEtc,
        },
        UI::WindowsAndMessaging::GetCursorPos,
    },
    core::{BOOL, Error, HRESULT, Interface, Ref, Result, implement},
};

/// Waits for the file manager's listing after the drop; `None` if it failed or the drop ended.
pub type Fetch = Box<dyn Fn() -> Option<Listing> + Send + Sync>;
/// Runs once the drop target has released the data object.
pub type End = Box<dyn FnOnce() + Send>;

pub enum Outcome {
    Cancelled,
    /// Released over this folder; the target was told the drag is over.
    Dropped(String),
    /// The target extracts the data on its own thread and calls `Fetch`.
    Started,
    /// The target accepted the drop but wanted the data synchronously, which would block the UI thread.
    Unsupported,
}

/// Runs the drag on the calling (UI, STA) thread and returns when the item is dropped or the drag is cancelled.
pub fn drag(fetch: Fetch, end: End) -> Result<Outcome> {
    let started = Arc::new(AtomicBool::new(false));
    let into = IntoName::default();
    let folder = Arc::new(OnceLock::new());
    let stream = create(fetch, end, started.clone(), into.clone())?;
    unsafe {
        OleInitialize(None)?;
        let data = CoGetInterfaceAndReleaseStream::<_, IDataObject>(&stream.0);
        // CoGetInterfaceAndReleaseStream already released it.
        std::mem::forget(stream);
        let result = data.map(|data| {
            let source: IDropSource = DropSource {
                into,
                folder: folder.clone(),
                accepted: Mutex::default(),
            }
            .into();
            let mut effect = DROPEFFECT_NONE;
            let hr = DoDragDrop(&data, &source, DROPEFFECT_COPY, &mut effect);
            (hr, effect)
        });
        OleUninitialize();
        let (hr, effect) = result?;
        Ok(if let Some(dir) = folder.get() {
            Outcome::Dropped(dir.clone())
        } else if hr == DRAGDROP_S_DROP && started.load(Ordering::SeqCst) {
            Outcome::Started
        } else if hr == DRAGDROP_S_DROP && effect != DROPEFFECT_NONE {
            Outcome::Unsupported
        } else if hr == DRAGDROP_S_DROP || hr == DRAGDROP_S_CANCEL {
            Outcome::Cancelled
        } else {
            return Err(hr.into());
        })
    }
}

struct SendStream(IStream);
// The marshaling stream exists to carry the interface to another thread.
unsafe impl Send for SendStream {}

/// The shell's data object, created in and only called from the MTA.
struct MtaDataObject(IDataObject);
// `#[implement]` requires Send + Sync; MTA interface pointers may be used from any MTA thread.
unsafe impl Send for MtaDataObject {}
unsafe impl Sync for MtaDataObject {}

/// Creates the data object in the MTA and returns it marshaled for the calling thread.
fn create(fetch: Fetch, end: End, started: Arc<AtomicBool>, into: IntoName) -> Result<SendStream> {
    static MTA: OnceLock<Result<()>> = OnceLock::new();
    // Keeps the MTA (and the object's stub) alive after the creating thread leaves it.
    MTA.get_or_init(|| unsafe { CoIncrementMTAUsage().map(|_| ()) })
        .clone()?;
    std::thread::spawn(move || unsafe {
        CoInitializeEx(None, COINIT_MULTITHREADED).ok()?;
        let made = (|| {
            let inner: IDataObject = SHCreateDataObject(None, None, None::<&IDataObject>)?;
            let object: IDataObject = DataObject {
                fetch,
                end: Mutex::new(Some(end)),
                items: Mutex::new(None),
                started,
                into,
                inner: MtaDataObject(inner),
            }
            .into();
            CoMarshalInterThreadInterfaceInStream(&IDataObject::IID, &object).map(SendStream)
        })();
        CoUninitialize();
        made
    })
    .join()
    .unwrap_or_else(|_| Err(Error::from(E_INVALIDARG)))
}

/// The folder name in Explorer's "Copy to <name>" hint, which it keeps up to date on the data object during the
/// drag: what it would really drop into (the folder shown, or one of its items under the cursor).
type IntoName = Arc<Mutex<Option<String>>>;

/// The folder name a drop description holds, if the drop would copy into a folder.
fn copy_into(medium: &STGMEDIUM) -> Option<String> {
    if medium.tymed != TYMED_HGLOBAL.0 as u32 {
        return None;
    }
    unsafe {
        let global = medium.u.hGlobal;
        if GlobalSize(global) < size_of::<DROPDESCRIPTION>() {
            return None;
        }
        let description = GlobalLock(global).cast::<DROPDESCRIPTION>();
        if description.is_null() {
            return None;
        }
        let DROPDESCRIPTION {
            r#type, szInsert, ..
        } = description.read_unaligned();
        let _ = GlobalUnlock(global);
        let len = szInsert.iter().position(|&c| c == 0)?;
        let name = String::from_utf16(&szInsert[..len]).ok()?;
        (r#type == DROPIMAGE_COPY && !name.is_empty()).then_some(name)
    }
}

fn formats() -> (u16, u16) {
    static IDS: OnceLock<(u16, u16)> = OnceLock::new();
    *IDS.get_or_init(|| unsafe {
        (
            RegisterClipboardFormatW(CFSTR_FILEDESCRIPTORW) as u16,
            RegisterClipboardFormatW(CFSTR_FILECONTENTS) as u16,
        )
    })
}

enum Request {
    Descriptor,
    Contents(i32),
}

fn request(f: &FORMATETC) -> Option<Request> {
    let (descriptor, contents) = formats();
    if f.dwAspect != DVASPECT_CONTENT.0 {
        None
    } else if f.cfFormat == descriptor && f.tymed & TYMED_HGLOBAL.0 as u32 != 0 {
        Some(Request::Descriptor)
    } else if f.cfFormat == contents && f.tymed & TYMED_ISTREAM.0 as u32 != 0 {
        Some(Request::Contents(f.lindex))
    } else {
        None
    }
}

#[implement(IDataObject, IDataObjectAsyncCapability)]
struct DataObject {
    fetch: Fetch,
    /// Behind a mutex only for `Sync`; taken once in `Drop`.
    end: Mutex<Option<End>>,
    /// `None` until fetched; `Some(None)` when the listing failed.
    items: Mutex<Option<Option<Listing>>>,
    started: Arc<AtomicBool>,
    into: IntoName,
    /// Keeps the formats the shell stores on the object (drop description, drag image…).
    inner: MtaDataObject,
}

impl Drop for DataObject {
    fn drop(&mut self) {
        let end = self.end.get_mut().unwrap_or_else(PoisonError::into_inner);
        if let Some(end) = end.take() {
            end();
        }
    }
}

impl DataObject {
    fn with_items(&self, f: impl FnOnce(&Listing) -> Result<STGMEDIUM>) -> Result<STGMEDIUM> {
        // Before the drop (or for a synchronous target) waiting for the listing would block a UI thread.
        if !self.started.load(Ordering::SeqCst) {
            return Err(DV_E_FORMATETC.into());
        }
        let mut items = self.items.lock().unwrap_or_else(PoisonError::into_inner);
        match items.get_or_insert_with(|| (self.fetch)()) {
            Some(items) => f(items),
            None => Err(ERROR_CANCELLED.to_hresult().into()),
        }
    }
}

impl IDataObject_Impl for DataObject_Impl {
    fn GetData(&self, f: *const FORMATETC) -> Result<STGMEDIUM> {
        let f = unsafe { f.as_ref() }.ok_or_else(|| Error::from(E_INVALIDARG))?;
        match request(f) {
            Some(Request::Descriptor) => self.with_items(|listing| descriptor(&listing.items)),
            Some(Request::Contents(index)) => self.with_items(|listing| contents(listing, index)),
            None => unsafe { self.inner.0.GetData(f) },
        }
    }

    fn GetDataHere(&self, _: *const FORMATETC, _: *mut STGMEDIUM) -> Result<()> {
        Err(E_NOTIMPL.into())
    }

    fn QueryGetData(&self, f: *const FORMATETC) -> HRESULT {
        match unsafe { f.as_ref() } {
            Some(f) if request(f).is_some() => S_OK,
            Some(f) => unsafe { self.inner.0.QueryGetData(f) },
            None => E_INVALIDARG,
        }
    }

    fn GetCanonicalFormatEtc(&self, f: *const FORMATETC, out: *mut FORMATETC) -> HRESULT {
        unsafe { self.inner.0.GetCanonicalFormatEtc(f, out) }
    }

    fn SetData(&self, f: *const FORMATETC, medium: *const STGMEDIUM, release: BOOL) -> Result<()> {
        static DESCRIPTION: OnceLock<u16> = OnceLock::new();
        let description = *DESCRIPTION
            .get_or_init(|| unsafe { RegisterClipboardFormatW(CFSTR_DROPDESCRIPTION) as u16 });
        // Before the inner object takes the medium over.
        if let (Some(f), Some(medium)) = unsafe { (f.as_ref(), medium.as_ref()) }
            && f.cfFormat == description
        {
            *self.into.lock().unwrap_or_else(PoisonError::into_inner) = copy_into(medium);
        }
        unsafe { self.inner.0.SetData(f, medium, release.as_bool()) }
    }

    fn EnumFormatEtc(&self, direction: u32) -> Result<IEnumFORMATETC> {
        if direction != DATADIR_GET.0 as u32 {
            return Err(E_NOTIMPL.into());
        }
        let (descriptor, contents) = formats();
        let format = |cf_format, tymed: i32| FORMATETC {
            cfFormat: cf_format,
            ptd: std::ptr::null_mut(),
            dwAspect: DVASPECT_CONTENT.0,
            lindex: -1,
            tymed: tymed as u32,
        };
        unsafe {
            SHCreateStdEnumFmtEtc(&[
                format(descriptor, TYMED_HGLOBAL.0),
                format(contents, TYMED_ISTREAM.0),
            ])
        }
    }

    fn DAdvise(&self, _: *const FORMATETC, _: u32, _: Ref<IAdviseSink>) -> Result<u32> {
        Err(OLE_E_ADVISENOTSUPPORTED.into())
    }

    fn DUnadvise(&self, _: u32) -> Result<()> {
        Err(OLE_E_ADVISENOTSUPPORTED.into())
    }

    fn EnumDAdvise(&self) -> Result<IEnumSTATDATA> {
        Err(OLE_E_ADVISENOTSUPPORTED.into())
    }
}

impl IDataObjectAsyncCapability_Impl for DataObject_Impl {
    fn SetAsyncMode(&self, _: BOOL) -> Result<()> {
        Ok(())
    }

    fn GetAsyncMode(&self) -> Result<BOOL> {
        Ok(true.into())
    }

    fn StartOperation(&self, _: Ref<IBindCtx>) -> Result<()> {
        self.started.store(true, Ordering::SeqCst);
        Ok(())
    }

    fn InOperation(&self) -> Result<BOOL> {
        Ok(self.started.load(Ordering::SeqCst).into())
    }

    // Cleanup runs when the target releases the object (`Drop`), after its last read.
    fn EndOperation(&self, _: HRESULT, _: Ref<IBindCtx>, _: u32) -> Result<()> {
        Ok(())
    }
}

fn filetime(item: &Item) -> Option<FILETIME> {
    // 100 ns intervals since 1601-01-01
    const EPOCH_DIFF: u64 = 116_444_736_000_000_000;
    let since_1970 = item.modified?.duration_since(UNIX_EPOCH).ok()?;
    let t = u64::try_from(since_1970.as_nanos() / 100).ok()? + EPOCH_DIFF;
    Some(FILETIME {
        dwLowDateTime: t as u32,
        dwHighDateTime: (t >> 32) as u32,
    })
}

fn describe(item: &Item) -> Result<FILEDESCRIPTORW> {
    let name: Vec<u16> = item.rel.encode_utf16().collect();
    let mut file_name = [0u16; 260];
    // The name is NUL-terminated; the caller already rejected longer paths with a message.
    if name.len() >= file_name.len() {
        return Err(E_INVALIDARG.into());
    }
    file_name[..name.len()].copy_from_slice(&name);
    let mut d = FILEDESCRIPTORW {
        cFileName: file_name,
        ..Default::default()
    };
    let mut flags = FD_ATTRIBUTES.0 | FD_UNICODE.0 | FD_PROGRESSUI.0;
    if item.dir {
        d.dwFileAttributes = FILE_ATTRIBUTE_DIRECTORY.0;
    } else {
        d.dwFileAttributes = FILE_ATTRIBUTE_NORMAL.0;
    }
    if let Some(size) = item.size {
        flags |= FD_FILESIZE.0;
        d.nFileSizeHigh = (size >> 32) as u32;
        d.nFileSizeLow = size as u32;
    }
    if let Some(t) = filetime(item) {
        flags |= FD_WRITESTIME.0;
        d.ftLastWriteTime = t;
    }
    d.dwFlags = flags as u32;
    Ok(d)
}

fn descriptor(items: &[Item]) -> Result<STGMEDIUM> {
    let list = items.iter().map(describe).collect::<Result<Vec<_>>>()?;
    let size = size_of::<FILEGROUPDESCRIPTORW>()
        + list.len().saturating_sub(1) * size_of::<FILEDESCRIPTORW>();
    unsafe {
        let global = GlobalAlloc(GMEM_MOVEABLE, size)?;
        let group = GlobalLock(global).cast::<FILEGROUPDESCRIPTORW>();
        if group.is_null() {
            let _ = GlobalFree(Some(global));
            return Err(E_OUTOFMEMORY.into());
        }
        std::ptr::addr_of_mut!((*group).cItems).write_unaligned(list.len() as u32);
        let first = std::ptr::addr_of_mut!((*group).fgd).cast::<FILEDESCRIPTORW>();
        for (i, d) in list.into_iter().enumerate() {
            first.add(i).write_unaligned(d);
        }
        // Returns FALSE once the lock count reaches zero; that is the expected outcome here.
        let _ = GlobalUnlock(global);
        Ok(STGMEDIUM {
            tymed: TYMED_HGLOBAL.0 as u32,
            u: STGMEDIUM_0 { hGlobal: global },
            pUnkForRelease: ManuallyDrop::new(None),
        })
    }
}

fn contents(listing: &Listing, index: i32) -> Result<STGMEDIUM> {
    let (contents, item) = usize::try_from(index)
        .ok()
        .and_then(|i| Some((listing.contents(i)?, &listing.items[i])))
        .ok_or_else(|| Error::from(DV_E_LINDEX))?;
    let stream: IStream = ReadStream {
        contents: Mutex::new(contents),
        size: item.size,
        modified: filetime(item).unwrap_or_default(),
    }
    .into();
    Ok(STGMEDIUM {
        tymed: TYMED_ISTREAM.0 as u32,
        u: STGMEDIUM_0 {
            pstm: ManuallyDrop::new(Some(stream)),
        },
        pUnkForRelease: ManuallyDrop::new(None),
    })
}

/// A dropped file's contents, read while it downloads. Forward only: the target copies it front to back.
#[implement(IStream)]
struct ReadStream {
    contents: Mutex<Contents>,
    size: Option<u64>,
    modified: FILETIME,
}

impl ReadStream_Impl {
    /// Fills `buf` unless the file ends first: callers take a short read for the end of the stream.
    fn fill(&self, buf: &mut [u8]) -> std::io::Result<usize> {
        let mut contents = self.contents.lock().unwrap_or_else(PoisonError::into_inner);
        let mut n = 0;
        while n < buf.len() {
            match contents.read(&mut buf[n..])? {
                0 => break,
                read => n += read,
            }
        }
        Ok(n)
    }
}

impl ISequentialStream_Impl for ReadStream_Impl {
    fn Read(&self, pv: *mut c_void, cb: u32, pcbread: *mut u32) -> HRESULT {
        if pv.is_null() {
            return STG_E_INVALIDPOINTER;
        }
        let buf = unsafe { std::slice::from_raw_parts_mut(pv.cast::<u8>(), cb as usize) };
        let Ok(n) = self.fill(buf) else {
            return STG_E_READFAULT;
        };
        if let Some(read) = unsafe { pcbread.as_mut() } {
            *read = n as u32;
        }
        if n < buf.len() { S_FALSE } else { S_OK }
    }

    fn Write(&self, _: *const c_void, _: u32, _: *mut u32) -> HRESULT {
        STG_E_ACCESSDENIED
    }
}

impl IStream_Impl for ReadStream_Impl {
    fn Seek(&self, offset: i64, origin: STREAM_SEEK, new: *mut u64) -> Result<()> {
        let pos = self
            .contents
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .pos();
        let target = match origin {
            STREAM_SEEK_SET => u64::try_from(offset).ok(),
            STREAM_SEEK_CUR => pos.checked_add_signed(offset),
            STREAM_SEEK_END => self.size.and_then(|size| size.checked_add_signed(offset)),
            _ => None,
        };
        // Only "where am I" (and rewinding a stream not read yet) can be answered without the whole file.
        if target != Some(pos) {
            return Err(STG_E_INVALIDFUNCTION.into());
        }
        if let Some(new) = unsafe { new.as_mut() } {
            *new = pos;
        }
        Ok(())
    }

    fn SetSize(&self, _: u64) -> Result<()> {
        Err(STG_E_ACCESSDENIED.into())
    }

    fn CopyTo(&self, to: Ref<IStream>, cb: u64, read: *mut u64, written: *mut u64) -> Result<()> {
        let to = to.ok()?;
        let mut buf = vec![0u8; 256 * 1024];
        let (mut total_read, mut total_written) = (0u64, 0u64);
        let result = loop {
            let want = (cb - total_read).min(buf.len() as u64) as usize;
            if want == 0 {
                break Ok(());
            }
            let n = match self.fill(&mut buf[..want]) {
                Ok(n) => n,
                Err(_) => break Err(STG_E_READFAULT.into()),
            };
            total_read += n as u64;
            let mut put = 0;
            let hr = unsafe { to.Write(buf.as_ptr().cast(), n as u32, Some(&mut put)) };
            total_written += u64::from(put);
            if hr.is_err() {
                break Err(hr.into());
            }
            if n < want {
                break Ok(());
            }
        };
        unsafe {
            if let Some(read) = read.as_mut() {
                *read = total_read;
            }
            if let Some(written) = written.as_mut() {
                *written = total_written;
            }
        }
        result
    }

    fn Commit(&self, _: &STGC) -> Result<()> {
        Ok(())
    }

    fn Revert(&self) -> Result<()> {
        Ok(())
    }

    fn LockRegion(&self, _: u64, _: u64, _: &LOCKTYPE) -> Result<()> {
        Err(STG_E_INVALIDFUNCTION.into())
    }

    fn UnlockRegion(&self, _: u64, _: u64, _: u32) -> Result<()> {
        Err(STG_E_INVALIDFUNCTION.into())
    }

    fn Stat(&self, out: *mut STATSTG, _: &STATFLAG) -> Result<()> {
        let out = unsafe { out.as_mut() }.ok_or_else(|| Error::from(STG_E_INVALIDPOINTER))?;
        // No name (pwcsName stays null), as with STATFLAG_NONAME: the descriptor carries it.
        *out = STATSTG {
            r#type: STGTY_STREAM.0 as u32,
            cbSize: self.size.unwrap_or(0),
            mtime: self.modified,
            grfMode: STGM_READ,
            ..Default::default()
        };
        Ok(())
    }

    fn Clone(&self) -> Result<IStream> {
        Err(E_NOTIMPL.into())
    }
}

#[implement(IDropSource)]
struct DropSource {
    into: IntoName,
    /// Set when the button is released over a folder known for certain.
    folder: Arc<OnceLock<String>>,
    /// Where the cursor was when the target last accepted a copy. OLE gives feedback after every `DragOver`, so if
    /// the cursor is still there on release, `into` is the target's answer for that place and not an earlier one.
    accepted: Mutex<Option<POINT>>,
}

fn cursor() -> Option<POINT> {
    let mut at = POINT::default();
    unsafe { GetCursorPos(&mut at) }.ok().map(|()| at)
}

impl DropSource {
    /// The folder under the released button, if Explorer named it for this very point.
    fn released(&self) -> Option<String> {
        let at = cursor()?;
        if *self.accepted.lock().unwrap_or_else(PoisonError::into_inner) != Some(at) {
            return None;
        }
        let name = self.into.lock().unwrap_or_else(PoisonError::into_inner);
        win_folder::at(at, name.clone()?)
    }
}

impl IDropSource_Impl for DropSource_Impl {
    fn QueryContinueDrag(&self, escape: BOOL, keys: MODIFIERKEYS_FLAGS) -> HRESULT {
        if escape.as_bool() {
            DRAGDROP_S_CANCEL
        } else if (keys & MK_LBUTTON).0 != 0 {
            S_OK
        } else if let Some(dir) = self.released() {
            let _ = self.folder.set(dir);
            DRAGDROP_S_CANCEL
        } else {
            DRAGDROP_S_DROP
        }
    }

    fn GiveFeedback(&self, effect: DROPEFFECT) -> HRESULT {
        *self.accepted.lock().unwrap_or_else(PoisonError::into_inner) =
            cursor().filter(|_| (effect & DROPEFFECT_COPY) != DROPEFFECT_NONE);
        DRAGDROP_S_USEDEFAULTCURSORS
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::drag_out::{
        finish,
        tests::{download, file, folder, listing},
    };
    use std::{
        thread,
        time::{Duration, Instant},
    };

    /// The data object after the drop, built in this thread's MTA (the drag marshals it from one).
    fn dropped(listing: Listing) -> IDataObject {
        unsafe { CoInitializeEx(None, COINIT_MULTITHREADED).ok().unwrap() };
        let listing = Mutex::new(Some(listing));
        DataObject {
            fetch: Box::new(move || listing.lock().unwrap().take()),
            end: Mutex::new(None),
            items: Mutex::new(None),
            started: Arc::new(AtomicBool::new(true)),
            into: IntoName::default(),
            inner: MtaDataObject(unsafe {
                SHCreateDataObject(None, None, None::<&IDataObject>).unwrap()
            }),
        }
        .into()
    }

    fn get(data: &IDataObject, contents: bool, lindex: i32) -> Result<STGMEDIUM> {
        let (descriptor_format, contents_format) = formats();
        let (cf_format, tymed) = if contents {
            (contents_format, TYMED_ISTREAM)
        } else {
            (descriptor_format, TYMED_HGLOBAL)
        };
        unsafe {
            data.GetData(&FORMATETC {
                cfFormat: cf_format,
                ptd: std::ptr::null_mut(),
                dwAspect: DVASPECT_CONTENT.0,
                lindex,
                tymed: tymed.0 as u32,
            })
        }
    }

    fn descriptors(data: &IDataObject) -> Vec<(String, u32, u64)> {
        let medium = get(data, false, -1).unwrap();
        unsafe {
            let global = medium.u.hGlobal;
            let group = GlobalLock(global).cast::<FILEGROUPDESCRIPTORW>();
            let count = std::ptr::addr_of!((*group).cItems).read_unaligned() as usize;
            let first = std::ptr::addr_of!((*group).fgd).cast::<FILEDESCRIPTORW>();
            let list = (0..count)
                .map(|i| {
                    let d = first.add(i).read_unaligned();
                    // A copy: the struct is packed.
                    let name = d.cFileName;
                    let len = name.iter().position(|&c| c == 0).unwrap();
                    let size = (u64::from(d.nFileSizeHigh) << 32) | u64::from(d.nFileSizeLow);
                    (String::from_utf16(&name[..len]).unwrap(), d.dwFlags, size)
                })
                .collect();
            let _ = GlobalUnlock(global);
            let _ = GlobalFree(Some(global));
            list
        }
    }

    fn stream(data: &IDataObject, index: i32) -> IStream {
        let mut medium = get(data, true, index).unwrap();
        unsafe { ManuallyDrop::take(&mut medium.u.pstm) }.unwrap()
    }

    fn read(stream: &IStream, len: u32) -> (HRESULT, Vec<u8>) {
        let mut buf = vec![0u8; len as usize];
        let mut n = 0;
        let hr = unsafe { stream.Read(buf.as_mut_ptr().cast(), len, Some(&mut n)) };
        buf.truncate(n as usize);
        (hr, buf)
    }

    #[test]
    fn the_target_gets_the_listing_at_once_and_reads_files_while_they_download() {
        let (dir, id, listing) = listing(vec![folder(&["docs"]), file(&["docs", "a.bin"], 6)]);
        let data = dropped(listing);
        // Nothing has downloaded yet.
        let got = descriptors(&data);
        assert_eq!(got.len(), 2);
        assert_eq!(
            (got[0].0.as_str(), got[0].1 & FD_FILESIZE.0 as u32),
            ("docs", 0)
        );
        assert_eq!(got[1].0, r"docs\a.bin");
        assert_ne!(got[1].1 & FD_FILESIZE.0 as u32, 0);
        assert_eq!(got[1].2, 6);
        assert!(get(&data, true, 0).is_err(), "a folder has no contents");

        let stream = stream(&data, 1);
        let target = dir.path().join("docs").join("a.bin");
        let pause = Duration::from_millis(300);
        let writer = thread::spawn(move || download(&target, &[b"abc", b"def"], pause));
        let started = Instant::now();
        assert_eq!(read(&stream, 3), (S_OK, b"abc".to_vec()));
        assert!(
            started.elapsed() >= pause,
            "read before the bytes were written"
        );
        assert!(!writer.is_finished(), "waited for the whole file");
        assert_eq!(read(&stream, 16), (S_FALSE, b"def".to_vec()));
        assert_eq!(read(&stream, 16), (S_FALSE, Vec::new()));
        writer.join().unwrap();

        let mut stat = STATSTG::default();
        unsafe { stream.Stat(&mut stat, STATFLAG(1)) }.unwrap();
        assert_eq!(stat.cbSize, 6);
        let mut pos = 0;
        unsafe { stream.Seek(0, STREAM_SEEK_CUR, Some(&mut pos)) }.unwrap();
        assert_eq!(pos, 6);
        assert!(unsafe { stream.Seek(0, STREAM_SEEK_SET, None) }.is_err());
        finish(id, true);
    }

    #[test]
    fn reads_fail_once_the_download_fails_or_the_drop_is_cancelled() {
        let (_dir, id, listing) = listing(vec![file(&["a.bin"], 6)]);
        let data = dropped(listing);
        let stream = stream(&data, 0);
        let cancel = thread::spawn(move || {
            thread::sleep(Duration::from_millis(200));
            finish(id, false);
        });
        assert_eq!(read(&stream, 16).0, STG_E_READFAULT);
        cancel.join().unwrap();
    }

    #[test]
    fn a_release_without_a_known_folder_is_an_ordinary_drop() {
        let folder = Arc::new(OnceLock::new());
        let source: IDropSource = DropSource {
            into: IntoName::default(),
            folder: folder.clone(),
            accepted: Mutex::default(),
        }
        .into();
        let ask = |escape: bool, keys| unsafe { source.QueryContinueDrag(escape, keys) };
        assert_eq!(ask(false, MK_LBUTTON), S_OK);
        // Not accepted, then accepted by a target that names no folder
        assert_eq!(ask(false, MODIFIERKEYS_FLAGS(0)), DRAGDROP_S_DROP);
        let _ = unsafe { source.GiveFeedback(DROPEFFECT_COPY) };
        assert_eq!(ask(false, MODIFIERKEYS_FLAGS(0)), DRAGDROP_S_DROP);
        assert_eq!(ask(true, MK_LBUTTON), DRAGDROP_S_CANCEL);
        assert!(folder.get().is_none());
    }

    /// Drags our object, marshaled as in a real drag, over a real Explorer view in a window that is never shown.
    #[test]
    fn explorer_names_the_folder_under_the_cursor() {
        use windows::{
            Win32::{
                Foundation::{POINTL, RECT},
                System::{Com::CLSCTX_INPROC_SERVER, Com::CoCreateInstance, Ole::IDropTarget},
                UI::{
                    Shell::{
                        ExplorerBrowser, FOLDERSETTINGS, FVM_DETAILS, IExplorerBrowser, IShellItem,
                        IShellView, SHCreateItemFromParsingName,
                    },
                    WindowsAndMessaging::{
                        CreateWindowExW, DestroyWindow, DispatchMessageW, FindWindowExW, GetPropW,
                        GetWindowRect, MSG, PM_REMOVE, PeekMessageW, WINDOW_EX_STYLE,
                        WS_OVERLAPPEDWINDOW,
                    },
                },
            },
            core::{HSTRING, w},
        };
        let dir = tempfile::tempdir().unwrap();
        let shown = dir.path().join("shown");
        std::fs::create_dir_all(shown.join("sub")).unwrap();
        std::fs::copy(std::env::current_exe().unwrap(), shown.join("app.exe")).unwrap();
        unsafe {
            OleInitialize(None).unwrap();
            let window = CreateWindowExW(
                WINDOW_EX_STYLE(0),
                w!("STATIC"),
                None,
                WS_OVERLAPPEDWINDOW,
                0,
                0,
                800,
                600,
                None,
                None,
                None,
                None,
            )
            .unwrap();
            let browser: IExplorerBrowser =
                CoCreateInstance(&ExplorerBrowser, None, CLSCTX_INPROC_SERVER).unwrap();
            let area = RECT {
                right: 700,
                bottom: 500,
                ..Default::default()
            };
            let settings = FOLDERSETTINGS {
                ViewMode: FVM_DETAILS.0 as u32,
                fFlags: 0,
            };
            browser.Initialize(window, &area, Some(&settings)).unwrap();
            let folder: IShellItem =
                SHCreateItemFromParsingName(&HSTRING::from(shown.as_os_str()), None).unwrap();
            browser.BrowseToObject(&folder, 0).unwrap();

            let into = IntoName::default();
            let ended = Arc::new(AtomicBool::new(false));
            let end = ended.clone();
            let stream = create(
                Box::new(|| None),
                Box::new(move || end.store(true, Ordering::SeqCst)),
                Default::default(),
                into.clone(),
            )
            .unwrap();
            let data: IDataObject = CoGetInterfaceAndReleaseStream(&stream.0).unwrap();
            std::mem::forget(stream);

            // The view lists its items in the background: look until both kinds of target were seen.
            let mut seen = std::collections::BTreeSet::new();
            let expected = [None, Some("shown".to_string()), Some("sub".to_string())];
            let started = Instant::now();
            while !expected.iter().all(|e| seen.contains(e)) {
                assert!(started.elapsed() < Duration::from_secs(20), "{seen:?}");
                let mut message = MSG::default();
                while PeekMessageW(&mut message, None, 0, 0, PM_REMOVE).as_bool() {
                    DispatchMessageW(&message);
                }
                let view: IShellView = browser.GetCurrentView().unwrap();
                let view = view.GetWindow().unwrap();
                let Ok(list) = FindWindowExW(Some(view), None, w!("DirectUIHWND"), None) else {
                    continue;
                };
                // The drop target OLE keeps on the window it is registered for.
                let raw = GetPropW(list, w!("OleDropTargetInterface")).0;
                let Some(over) = IDropTarget::from_raw_borrowed(&raw) else {
                    continue;
                };
                let mut at = RECT::default();
                GetWindowRect(list, &mut at).unwrap();
                let (x, mut effect) = (at.left + 40, DROPEFFECT_COPY);
                let y = at.top + 2;
                over.DragEnter(&data, MK_LBUTTON, POINTL { x, y }, &mut effect)
                    .unwrap();
                seen.clear();
                for y in (y..at.bottom).step_by(6) {
                    let mut effect = DROPEFFECT_COPY;
                    over.DragOver(MK_LBUTTON, POINTL { x, y }, &mut effect)
                        .unwrap();
                    seen.insert(into.lock().unwrap().clone());
                }
                over.DragLeave().unwrap();
                assert_eq!(*into.lock().unwrap(), None, "a hint left behind");
            }
            assert_eq!(seen.len(), expected.len(), "{seen:?}");
            browser.Destroy().unwrap();
            DestroyWindow(window).unwrap();
            drop(data);
            assert!(ended.load(Ordering::SeqCst), "the view kept the object");
        }
    }
}
