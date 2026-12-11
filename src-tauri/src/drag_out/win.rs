//! Remote items as virtual files (`CFSTR_FILEDESCRIPTORW` + `CFSTR_FILECONTENTS`).
//!
//! The drag starts at once with nothing downloaded. Explorer asks for the data only after the drop,
//! on its own background thread (`IDataObjectAsyncCapability`). The data object lives in the MTA,
//! so those calls run on COM worker threads and may wait for the download without blocking the UI
//! thread, which only holds a proxy for `DoDragDrop`.

use super::Item;
use std::{
    iter::once,
    mem::{ManuallyDrop, size_of},
    os::windows::ffi::OsStrExt,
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
            GlobalFree, OLE_E_ADVISENOTSUPPORTED, S_OK,
        },
        Storage::FileSystem::{FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_NORMAL},
        System::{
            Com::{
                COINIT_MULTITHREADED, CoIncrementMTAUsage, CoInitializeEx, CoUninitialize,
                DATADIR_GET, DVASPECT_CONTENT, FORMATETC, IAdviseSink, IBindCtx, IDataObject,
                IDataObject_Impl, IEnumFORMATETC, IEnumSTATDATA, IStream,
                Marshal::CoMarshalInterThreadInterfaceInStream, STGM_READ, STGM_SHARE_DENY_WRITE,
                STGMEDIUM, STGMEDIUM_0, StructuredStorage::CoGetInterfaceAndReleaseStream,
                TYMED_HGLOBAL, TYMED_ISTREAM,
            },
            DataExchange::RegisterClipboardFormatW,
            Memory::{GMEM_MOVEABLE, GlobalAlloc, GlobalLock, GlobalUnlock},
            Ole::{
                DROPEFFECT, DROPEFFECT_COPY, DROPEFFECT_NONE, DoDragDrop, IDropSource,
                IDropSource_Impl, OleInitialize, OleUninitialize,
            },
            SystemServices::{MK_LBUTTON, MODIFIERKEYS_FLAGS},
        },
        UI::Shell::{
            CFSTR_FILECONTENTS, CFSTR_FILEDESCRIPTORW, FD_ATTRIBUTES, FD_FILESIZE, FD_PROGRESSUI,
            FD_UNICODE, FD_WRITESTIME, FILEDESCRIPTORW, FILEGROUPDESCRIPTORW,
            IDataObjectAsyncCapability, IDataObjectAsyncCapability_Impl, SHCreateDataObject,
            SHCreateStdEnumFmtEtc, SHCreateStreamOnFileEx,
        },
    },
    core::{BOOL, Error, HRESULT, Interface, PCWSTR, Ref, Result, implement},
};

/// Waits for the download after the drop; `None` if it failed or was cancelled.
pub type Fetch = Box<dyn Fn() -> Option<Vec<Item>> + Send + Sync>;
/// Runs once the drop target has released the data object.
pub type End = Box<dyn FnOnce() + Send>;

pub enum Outcome {
    Cancelled,
    /// The target extracts the data on its own thread and calls `Fetch`.
    Started,
    /// The target accepted the drop but wanted the data synchronously, which would block the UI thread.
    Unsupported,
}

/// Runs the drag on the calling (UI, STA) thread and returns when the item is dropped or the drag is cancelled.
pub fn drag(fetch: Fetch, end: End) -> Result<Outcome> {
    let started = Arc::new(AtomicBool::new(false));
    let stream = create(fetch, end, started.clone())?;
    unsafe {
        OleInitialize(None)?;
        let data = CoGetInterfaceAndReleaseStream::<_, IDataObject>(&stream.0);
        // CoGetInterfaceAndReleaseStream already released it.
        std::mem::forget(stream);
        let result = data.map(|data| {
            let source: IDropSource = DropSource.into();
            let mut effect = DROPEFFECT_NONE;
            let hr = DoDragDrop(&data, &source, DROPEFFECT_COPY, &mut effect);
            (hr, effect)
        });
        OleUninitialize();
        let (hr, effect) = result?;
        Ok(if hr == DRAGDROP_S_DROP && started.load(Ordering::SeqCst) {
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
fn create(fetch: Fetch, end: End, started: Arc<AtomicBool>) -> Result<SendStream> {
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
    /// `None` until fetched; `Some(None)` when the download failed.
    items: Mutex<Option<Option<Vec<Item>>>>,
    started: Arc<AtomicBool>,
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
    fn with_items(&self, f: impl FnOnce(&[Item]) -> Result<STGMEDIUM>) -> Result<STGMEDIUM> {
        // Before the drop (or for a synchronous target) waiting for the download would block a UI thread.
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
            Some(Request::Descriptor) => self.with_items(descriptor),
            Some(Request::Contents(index)) => self.with_items(|items| contents(items, index)),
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
        flags |= FD_FILESIZE.0;
        d.dwFileAttributes = FILE_ATTRIBUTE_NORMAL.0;
        d.nFileSizeHigh = (item.size >> 32) as u32;
        d.nFileSizeLow = item.size as u32;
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

fn contents(items: &[Item], index: i32) -> Result<STGMEDIUM> {
    let item = usize::try_from(index)
        .ok()
        .and_then(|i| items.get(i))
        .filter(|item| !item.dir)
        .ok_or_else(|| Error::from(DV_E_LINDEX))?;
    let path: Vec<u16> = item.path.as_os_str().encode_wide().chain(once(0)).collect();
    let stream = unsafe {
        SHCreateStreamOnFileEx(
            PCWSTR(path.as_ptr()),
            (STGM_READ | STGM_SHARE_DENY_WRITE).0,
            FILE_ATTRIBUTE_NORMAL.0,
            false,
            None::<&IStream>,
        )?
    };
    Ok(STGMEDIUM {
        tymed: TYMED_ISTREAM.0 as u32,
        u: STGMEDIUM_0 {
            pstm: ManuallyDrop::new(Some(stream)),
        },
        pUnkForRelease: ManuallyDrop::new(None),
    })
}

#[implement(IDropSource)]
struct DropSource;

impl IDropSource_Impl for DropSource_Impl {
    fn QueryContinueDrag(&self, escape: BOOL, keys: MODIFIERKEYS_FLAGS) -> HRESULT {
        if escape.as_bool() {
            DRAGDROP_S_CANCEL
        } else if (keys & MK_LBUTTON).0 == 0 {
            DRAGDROP_S_DROP
        } else {
            S_OK
        }
    }

    fn GiveFeedback(&self, _: DROPEFFECT) -> HRESULT {
        DRAGDROP_S_USEDEFAULTCURSORS
    }
}
