// Saved identities and group defaults (both in the vault); the same resolution as profiles::resolve in Rust.
import { api, type Credentials, type GroupDefaults, type Identity, type Profile, type Protocol } from "./api";
import { app } from "./app.svelte";

export const creds = $state<Credentials>({ identities: [], groupDefaults: {} });

export async function loadCredentials(): Promise<void> {
  setCredentials(await api.credentialsList());
}

export function setCredentials(c: Credentials | null | undefined): void {
  creds.identities = c?.identities ?? [];
  creds.groupDefaults = c?.groupDefaults ?? {};
}

/** Protocols whose username and password can come from a linked identity */
export const usesLogin = (protocol: Protocol | undefined): boolean =>
  ["ssh", "ftp", "ftps", "ftpes", "webdav", "webdavs", "rdp"].includes(protocol ?? "ssh");
/** Protocols whose empty username is inherited from the group (an empty FTP/WebDAV username means anonymous) */
export const inheritsLogin = (protocol: Protocol | undefined): boolean => ["ssh", "rdp"].includes(protocol ?? "ssh");

/** The nearest value set on the group or one of its parent groups ("a/b" before "a") */
export function inherited<K extends keyof GroupDefaults>(group: string | null | undefined, key: K): GroupDefaults[K] | undefined {
  const parts = (group ?? "")
    .split("/")
    .map((s) => s.trim())
    .filter(Boolean);
  for (let n = parts.length; n > 0; n--) {
    const v = creds.groupDefaults[parts.slice(0, n).join("/")]?.[key];
    if (v != null && v !== "") return v;
  }
  return undefined;
}

/** The identity a profile logs in with: its linked one, else (with an empty username) its group's */
export function identityOf(p: Pick<Profile, "protocol" | "identityId" | "username" | "group">): Identity | undefined {
  if (!usesLogin(p.protocol)) return undefined;
  const id = p.identityId || (inheritsLogin(p.protocol) && !p.username.trim() ? inherited(p.group, "identityId") : null);
  return id ? creds.identities.find((i) => i.id === id) : undefined;
}

/** The profile as a connection uses it: its identity's login, and empty fields filled from the group defaults */
export function resolveProfile(p: Profile): Profile {
  const r = { ...p };
  const i = identityOf(p);
  if (i) {
    r.username = i.username;
    if ((p.protocol ?? "ssh") === "ssh") {
      r.auth = i.auth;
      r.keyPath = i.keyPath ?? null;
      r.certPath = i.certPath ?? null;
    }
  } else if (inheritsLogin(p.protocol) && !p.username.trim()) {
    r.username = inherited(p.group, "username") ?? p.username;
  }
  if (!p.jumpProfileId) {
    const j = inherited(p.group, "jumpProfileId");
    // The jump host itself, a deleted or a non-SSH one is skipped (like the backend)
    const ok = j && j !== p.id && app.profiles.some((x) => x.id === j && (x.protocol ?? "ssh") === "ssh");
    r.jumpProfileId = ok ? j : (p.jumpProfileId ?? null);
  }
  if (p.keepaliveSecs == null) {
    const k = inherited(p.group, "keepaliveSecs");
    if (k != null) r.keepaliveSecs = k;
  }
  return r;
}
