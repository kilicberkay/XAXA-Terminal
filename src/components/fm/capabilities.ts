import { api, type FileEntry } from "../../lib/api";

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
    canExternalEdit: false,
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
    canExternalEdit: false,
    canReadBytes: false,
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
    canExternalEdit: false,
    canReadBytes: false,
    hasOwner: false,
  },
};

export const fileCapabilities = (protocol: FileProtocol): FileProtocolCapabilities => CAPABILITIES[protocol];
export const canChmod = (protocol: FileProtocol): boolean => CAPABILITIES[protocol].canChmod;
export const canRemoteFind = (protocol: FileProtocol): boolean => CAPABILITIES[protocol].canRemoteFind;
export const canCompress = (protocol: FileProtocol): boolean => CAPABILITIES[protocol].canCompress;
export const canSymlink = (protocol: FileProtocol): boolean => CAPABILITIES[protocol].canSymlink;
export const canPause = (protocol: FileProtocol): boolean => CAPABILITIES[protocol].canPause;
export const canServerCopy = (protocol: FileProtocol): boolean => CAPABILITIES[protocol].canServerCopy;

export interface RemoteFsAdapter {
  home(): Promise<string>;
  list(path: string, metadata?: (available: number | null, used: number | null, etags: Record<string, string>) => void): Promise<FileEntry[]>;
  mkdir(path: string): Promise<void>;
  remove(path: string, isDir: boolean): Promise<void>;
  rename(from: string, to: string): Promise<void>;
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
      remove: (path, isDir) => api.ftpRemove(connId, path, isDir),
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
      remove: (path, isDir) => api.s3Delete(connId, path, isDir),
      rename: (from, to) => api.s3Rename(connId, from, to),
      readText: (path) => api.s3ReadText(connId, path),
      writeText: (path, content) => api.s3WriteText(connId, path, content),
    };
  }
  if (protocol === "webdav") {
    let lastRead: { path: string; content: string; etag: string | null } | undefined;
    return {
      home: () => api.webdavHome(connId),
      async list(path, metadata) {
        const { entries, available, used, etags } = await api.webdavList(connId, path);
        metadata?.(available, used, etags);
        return entries;
      },
      mkdir: (path) => api.webdavMkdir(connId, path),
      remove: (path) => api.webdavDelete(connId, path),
      rename: (from, to) => api.webdavRename(connId, from, to),
      async readText(path) {
        const [content, etag] = await api.webdavReadText(connId, path);
        lastRead = { path, content, etag };
        return content;
      },
      async writeText(path, content, expectedBaseline) {
        let expected: string | undefined;
        if (expectedBaseline === undefined) {
          expected = "";
        } else if (expectedBaseline === null) {
          expected = undefined;
        } else if (lastRead?.path === path && lastRead.content === expectedBaseline && lastRead.etag) {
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
    remove: (path, isDir) => api.sftpRemove(connId, path, isDir),
    rename: (from, to) => api.sftpRename(connId, from, to),
    readText: (path) => api.sftpReadText(connId, path),
    writeText: (path, content, expectedBaseline) => api.sftpWriteText(connId, path, content, expectedBaseline ?? undefined),
    readBytes: (path) => api.sftpReadBytes(connId, path),
  };
}
