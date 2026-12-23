import { api, type FileEntry } from "../../lib/api";
import { t } from "../../lib/i18n.svelte";
import { toast } from "../../lib/toast.svelte";

export type FileProtocol = "sftp" | "ftp" | "s3" | "webdav";

export interface FileProtocolCapabilities {
  canChmod: boolean;
  canRemoteFind: boolean;
  canCompress: boolean;
  canSymlink: boolean;
  canResume: boolean;
  /** A running transfer can stop and later continue from its partial file */
  canPause: boolean;
  canServerCopy: boolean;
  /** Folders can be uploaded and downloaded (S3/WebDAV transfers move single files only) */
  canFolderTransfer: boolean;
  canExternalEdit: boolean;
  canReadBytes: boolean;
  hasOwner: boolean;
}

const CAPABILITIES: Record<FileProtocol, FileProtocolCapabilities> = {
  sftp: {
    canChmod: true,
    canRemoteFind: true,
    canCompress: true,
    canSymlink: true,
    canResume: true,
    canPause: true,
    canServerCopy: true,
    canFolderTransfer: true,
    canExternalEdit: true,
    canReadBytes: true,
    hasOwner: true,
  },
  ftp: {
    canChmod: true,
    canRemoteFind: false,
    canCompress: false,
    canSymlink: false,
    canResume: false,
    canPause: true,
    canServerCopy: false,
    canFolderTransfer: true,
    canExternalEdit: true,
    canReadBytes: true,
    hasOwner: false,
  },
  s3: {
    canChmod: false,
    canRemoteFind: false,
    canCompress: false,
    canSymlink: false,
    canResume: false,
    canPause: false,
    canServerCopy: false,
    canFolderTransfer: false,
    canExternalEdit: true,
    canReadBytes: true,
    hasOwner: false,
  },
  webdav: {
    canChmod: false,
    canRemoteFind: false,
    canCompress: false,
    canSymlink: false,
    canResume: false,
    canPause: false,
    canServerCopy: false,
    canFolderTransfer: false,
    canExternalEdit: true,
    canReadBytes: true,
    hasOwner: false,
  },
};

export const isFileProtocol = (p: string): p is FileProtocol => Object.hasOwn(CAPABILITIES, p);
export const fileCapabilities = (protocol: FileProtocol): FileProtocolCapabilities => CAPABILITIES[protocol];
export const canChmod = (protocol: FileProtocol): boolean => CAPABILITIES[protocol].canChmod;
export const canRemoteFind = (protocol: FileProtocol): boolean => CAPABILITIES[protocol].canRemoteFind;
export const canCompress = (protocol: FileProtocol): boolean => CAPABILITIES[protocol].canCompress;
export const canSymlink = (protocol: FileProtocol): boolean => CAPABILITIES[protocol].canSymlink;
export const canPause = (protocol: FileProtocol): boolean => CAPABILITIES[protocol].canPause;
export const canServerCopy = (protocol: FileProtocol): boolean => CAPABILITIES[protocol].canServerCopy;

export interface RemoteFsAdapter {
  home(): Promise<string>;
  list(path: string, onEtags?: (byName: Record<string, string>) => void): Promise<FileEntry[]>;
  mkdir(path: string): Promise<void>;
  /** `opId` (see ops.svelte.ts) makes it cancellable and reports its progress; WebDAV deletes and renames in one request */
  remove(path: string, isDir: boolean, opId?: string): Promise<void>;
  /** `isDir` matters for S3, where a file `a` and a folder `a/` can share a name, and for WebDAV servers that want a folder's URL to end in `/` */
  rename(from: string, to: string, isDir: boolean, opId?: string): Promise<void>;
  readText(path: string): Promise<string>;
  writeText(path: string, content: string, expectedBaseline?: string | null): Promise<void>;
  readBytes?(path: string): Promise<string>;
}

export function remoteFs(protocol: FileProtocol, connId: string): RemoteFsAdapter {
  if (protocol === "ftp") {
    return {
      home: () => api.ftpHome(connId),
      list: (path) => api.ftpList(connId, path),
      mkdir: (path) => api.ftpMkdir(connId, path),
      remove: (path, isDir, opId) => api.ftpRemove(connId, path, isDir, opId),
      rename: (from, to) => api.ftpRename(connId, from, to),
      readText: (path) => api.ftpReadText(connId, path),
      writeText: (path, content) => api.ftpWriteText(connId, path, content),
      readBytes: (path) => api.ftpReadBytes(connId, path),
    };
  }
  if (protocol === "s3") {
    return {
      home: () => api.s3Home(connId),
      list: (path) => api.s3List(connId, path),
      mkdir: (path) => api.s3Mkdir(connId, path),
      remove: (path, isDir, opId) => api.s3Delete(connId, path, isDir, opId),
      rename: (from, to, isDir, opId) => api.s3Rename(connId, from, to, isDir, opId),
      readText: (path) => api.s3ReadText(connId, path),
      writeText: (path, content) => api.s3WriteText(connId, path, content),
      readBytes: (path) => api.s3ReadBytes(connId, path),
    };
  }
  if (protocol === "webdav") {
    let lastRead: { path: string; content: string; etag: string | null } | undefined;
    return {
      home: () => api.webdavHome(connId),
      async list(path, onEtags) {
        const { entries, etags, skipped } = await api.webdavList(connId, path);
        // Their names have no address the server would understand
        if (skipped?.length) {
          const names = skipped.slice(0, 3).join(", ") + (skipped.length > 3 ? ", …" : "");
          toast(t("fm.invalidNameSkipped", { name: names }), "error");
        }
        onEtags?.(etags);
        return entries;
      },
      mkdir: (path) => api.webdavMkdir(connId, path),
      remove: (path, isDir) => api.webdavDelete(connId, path, isDir),
      rename: (from, to, isDir) => api.webdavRename(connId, from, to, isDir),
      async readText(path) {
        const [content, etag] = await api.webdavReadText(connId, path);
        lastRead = { path, content, etag };
        return content;
      },
      // Binary preview does not touch lastRead: it holds the text baseline's ETag
      readBytes: (path) => api.webdavReadBytes(connId, path),
      async writeText(path, content, expectedBaseline) {
        let expected: string | undefined;
        if (expectedBaseline === undefined) {
          expected = "";
        } else if (expectedBaseline === null) {
          expected = undefined;
        } else if (lastRead?.path === path && lastRead.content === expectedBaseline && lastRead.etag && !lastRead.etag.startsWith("W/")) {
          expected = lastRead.etag;
        } else {
          const [current, tag] = await api.webdavReadText(connId, path);
          if (current !== expectedBaseline) throw "err.editor.conflict";
          expected = tag ?? undefined;
        }
        const etag = await api.webdavWriteText(connId, path, content, expected);
        lastRead = { path, content, etag };
      },
    };
  }
  return {
    home: () => api.sftpHome(connId),
    list: (path) => api.sftpList(connId, path),
    mkdir: (path) => api.sftpMkdir(connId, path),
    remove: (path, isDir, opId) => api.sftpRemove(connId, path, isDir, opId),
    rename: (from, to) => api.sftpRename(connId, from, to),
    readText: (path) => api.sftpReadText(connId, path),
    writeText: (path, content, expectedBaseline) => api.sftpWriteText(connId, path, content, expectedBaseline ?? undefined),
    readBytes: (path) => api.sftpReadBytes(connId, path),
  };
}

/** writeText checks the expected baseline itself (SFTP, WebDAV); FTP and S3 writes are read and compared first */
export const checksBaseline = (protocol: FileProtocol): boolean => protocol === "sftp" || protocol === "webdav";

const errKey = (e: unknown): string => (typeof e === "string" ? e : e instanceof Error ? e.message : String(e)).split("|", 1)[0];

/** The write found the file changed since the expected baseline */
export const isConflict = (e: unknown): boolean => errKey(e) === "err.editor.conflict";

/** A text read failed because the file is binary or over the text limit (every protocol returns these keys) */
export const isUnreadable = (e: unknown): boolean => ["err.sftp.notText", "err.sftp.tooBig"].includes(errKey(e));

/** The file's text on the server now; null when it does not exist (checked by listing its folder: no protocol shares a "not found" key) */
export async function readCurrent(rfs: RemoteFsAdapter, path: string): Promise<string | null> {
  try {
    return await rfs.readText(path);
  } catch (e) {
    const i = path.lastIndexOf("/");
    const name = path.slice(i + 1);
    const exists = await rfs.list(i > 0 ? path.slice(0, i) : "/").then(
      (entries) => entries.some((x) => x.name === name),
      () => true,
    );
    if (exists) throw e;
    return null;
  }
}
