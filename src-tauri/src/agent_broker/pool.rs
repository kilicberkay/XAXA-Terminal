//! Warm SSH connection pool & live tab reuse for the XAXA Agent Broker.
//!
//! Priority order for resolving an SSH connection for a profile:
//! 1. Reuse an already-connected live XAXA user tab (`SshState::find_live_tab_by_profile`) — zero handshake latency,
//!    automatically reuses 2FA / ProxyJump sessions that the user already authenticated.
//! 2. Reuse a live broker-owned pooled SSH connection (warm for 10 minutes after its last use, normally at most 8).
//! 3. Open a headless SSH connection via `ssh::connect_profile_headless` using vault secrets
//!    and strict `known_hosts` verification (never silently trusts unknown host keys), serialized per profile.
//!
//! 1 and 2 only count while the connection leads where the profile points now. A pooled connection that is in use
//! (`InUse`) is never closed for age or capacity.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use tauri::{AppHandle, Manager};

use crate::profiles::ProfileInput;
use crate::ssh::{self, HopAddr, SshHandle, SshState};
use crate::types::CmdResult;

const MAX_POOLED_CONNS: usize = 8;
const IDLE_TTL: Duration = Duration::from_secs(10 * 60);
/// How long a stop waits for a file write before it closes the connection anyway.
const WRITE_GRACE: Duration = Duration::from_secs(60);

struct Usage {
    users: usize,
    /// File writes under way: a stop lets them finish.
    writes: usize,
    /// When the last user left.
    released: Instant,
}

/// One user of a pooled connection: a running tool call or an open tunnel.
pub(crate) struct InUse(Arc<Mutex<Usage>>);

impl Drop for InUse {
    fn drop(&mut self) {
        let mut usage = self.0.lock().unwrap();
        usage.users -= 1;
        usage.released = Instant::now();
    }
}

impl InUse {
    /// Until the guard is dropped a stop does not close the connection: cut between the two steps of replacing a file,
    /// some servers would be left without it.
    pub(crate) fn writing(&self) -> Writing {
        self.0.lock().unwrap().writes += 1;
        Writing(self.0.clone())
    }
}

pub(crate) struct Writing(Arc<Mutex<Usage>>);

impl Drop for Writing {
    fn drop(&mut self) {
        self.0.lock().unwrap().writes -= 1;
    }
}

struct PooledConn {
    profile_id: String,
    route: Vec<HopAddr>,
    usage: Arc<Mutex<Usage>>,
    /// Not handed out again; closed once its last user is done.
    retired: bool,
}

impl PooledConn {
    fn new(profile_id: String, route: Vec<HopAddr>, now: Instant) -> Self {
        Self {
            profile_id,
            route,
            usage: Arc::new(Mutex::new(Usage {
                users: 0,
                writes: 0,
                released: now,
            })),
            retired: false,
        }
    }

    fn enter(&self) -> InUse {
        self.usage.lock().unwrap().users += 1;
        InUse(self.usage.clone())
    }

    fn is_writing(&self) -> bool {
        self.usage.lock().unwrap().writes > 0
    }

    /// None while in use.
    fn idle_since(&self) -> Option<Instant> {
        let usage = self.usage.lock().unwrap();
        (usage.users == 0).then_some(usage.released)
    }

    fn expired(&self, now: Instant) -> bool {
        self.idle_since()
            .is_some_and(|t| self.retired || now.saturating_duration_since(t) >= IDLE_TTL)
    }
}

#[derive(Default)]
pub struct BrokerPool {
    /// By connection id.
    owned: Mutex<HashMap<String, PooledConn>>,
    connecting: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    epoch: AtomicU64,
}

pub(crate) struct AcquiredSsh {
    pub(crate) conn_id: String,
    pub(crate) handle: Arc<SshHandle>,
    pub(crate) reused_tab: bool,
    /// None on a user's tab: the user decides how long that stays open.
    pub(crate) in_use: Option<InUse>,
}

fn spawn_disconnect(app: &AppHandle, conn_id: String) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let _ = ssh::ssh_disconnect(app, conn_id).await;
    });
}

impl BrokerPool {
    fn profile_lock(&self, profile_id: &str) -> Arc<tokio::sync::Mutex<()>> {
        let mut map = self.connecting.lock().unwrap();
        map.entry(profile_id.to_owned())
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
            .clone()
    }

    fn prune_connecting(&self, profile_id: &str) {
        let mut map = self.connecting.lock().unwrap();
        if map
            .get(profile_id)
            .is_some_and(|v| Arc::strong_count(v) == 1)
        {
            map.remove(profile_id);
        }
    }

    #[cfg(test)]
    fn is_owned_conn(&self, conn_id: &str) -> bool {
        self.owned.lock().unwrap().contains_key(conn_id)
    }

    fn take_expired(&self, now: Instant) -> Vec<String> {
        let mut map = self.owned.lock().unwrap();
        map.extract_if(|_, v| v.expired(now))
            .map(|(id, _)| id)
            .collect()
    }

    /// Returns the connections to close: the profile's earlier one and, over capacity, the one idle the longest. One in
    /// use is retired or left alone instead, so the pool can be over its size for a while.
    fn insert_owned(&self, conn_id: String, conn: PooledConn) -> Vec<String> {
        let mut map = self.owned.lock().unwrap();
        for old in map.values_mut().filter(|v| v.profile_id == conn.profile_id) {
            old.retired = true;
        }
        let mut to_close: Vec<String> = map
            .extract_if(|_, v| v.retired && v.idle_since().is_some())
            .map(|(id, _)| id)
            .collect();
        if map.len() >= MAX_POOLED_CONNS
            && let Some((_, oldest)) = map
                .iter()
                .filter_map(|(id, v)| Some((v.idle_since()?, id.clone())))
                .min()
        {
            map.remove(&oldest);
            to_close.push(oldest);
        }
        map.insert(conn_id, conn);
        to_close
    }

    /// The connection to close now; None when it is not this profile's or still in use (then it is retired).
    fn evict_entry(&self, profile_id: &str, conn_id: &str) -> Option<String> {
        let mut map = self.owned.lock().unwrap();
        let entry = map
            .get_mut(conn_id)
            .filter(|e| e.profile_id == profile_id)?;
        entry.retired = true;
        entry.idle_since()?;
        map.remove(conn_id);
        Some(conn_id.to_owned())
    }

    fn drain_entries(&self) -> Vec<(String, PooledConn)> {
        self.epoch.fetch_add(1, Ordering::SeqCst);
        let conns = self.owned.lock().unwrap().drain().collect();
        self.connecting
            .lock()
            .unwrap()
            .retain(|_, v| Arc::strong_count(v) > 1);
        conns
    }

    /// Attempts to return an already-connected live user tab (if `tabs`) or broker-owned pooled connection.
    /// Evicts and disconnects any expired, closed or outdated pooled connection.
    fn try_reuse(
        &self,
        app: &AppHandle,
        profile_id: &str,
        route: &[HopAddr],
        tabs: bool,
    ) -> Option<AcquiredSsh> {
        let ssh_state = app.state::<SshState>();
        if tabs
            && let Some((conn_id, handle)) = ssh_state.find_live_tab_by_profile(profile_id, route)
        {
            return Some(AcquiredSsh {
                conn_id,
                handle,
                reused_tab: true,
                in_use: None,
            });
        }

        for cid in self.take_expired(Instant::now()) {
            spawn_disconnect(app, cid);
        }
        let (conn_id, in_use) = {
            let map = self.owned.lock().unwrap();
            let (id, entry) = map
                .iter()
                .find(|(_, v)| v.profile_id == profile_id && !v.retired)?;
            // The profile was edited: this one still leads to the old server.
            let current = ssh::same_route(route, &entry.route);
            (id.clone(), current.then(|| entry.enter()))
        };
        if in_use.is_some()
            && let Ok(handle) = ssh_state.handle(&conn_id)
            && !handle.is_closed()
        {
            return Some(AcquiredSsh {
                conn_id,
                handle,
                reused_tab: false,
                in_use,
            });
        }
        drop(in_use);
        self.evict(app, profile_id, &conn_id);
        None
    }

    /// Returns a warm `SshHandle` for `profile`, preferring a live user tab, then a broker-pooled
    /// connection, and finally opening a new headless connection via the vault (serialized per profile).
    pub(crate) async fn acquire_ssh(
        &self,
        app: &AppHandle,
        profile: &ProfileInput,
    ) -> CmdResult<AcquiredSsh> {
        self.acquire(app, profile, true).await
    }

    /// Acquires a connection and runs `open` on it. When the server refuses the channel (`MaxSessions` is shared with
    /// the user's terminals, or the connection went stale) a pooled one is tried once; the first error is reported.
    pub(crate) async fn acquire_with<T, Fut>(
        &self,
        app: &AppHandle,
        profile: &ProfileInput,
        open: impl Fn(String, Arc<SshHandle>) -> Fut,
    ) -> CmdResult<(AcquiredSsh, T)>
    where
        Fut: Future<Output = CmdResult<T>>,
    {
        let acquired = self.acquire(app, profile, true).await?;
        let first = match open(acquired.conn_id.clone(), acquired.handle.clone()).await {
            Ok(opened) => return Ok((acquired, opened)),
            Err(e) => e,
        };
        if !first.starts_with("err.ssh.channel") && !first.starts_with("err.sftp.channel") {
            return Err(first);
        }
        let conn_id = acquired.conn_id.clone();
        // Released first: one that nobody else uses is then closed at once.
        drop(acquired);
        self.evict(app, &profile.id, &conn_id);
        let Ok(acquired) = self.acquire(app, profile, false).await else {
            return Err(first);
        };
        match open(acquired.conn_id.clone(), acquired.handle.clone()).await {
            Ok(opened) => Ok((acquired, opened)),
            Err(_) => {
                // Its one channel may be taken by its own SFTP session: the next call gets a new connection.
                let conn_id = acquired.conn_id.clone();
                drop(acquired);
                self.evict(app, &profile.id, &conn_id);
                Err(first)
            }
        }
    }

    async fn acquire(
        &self,
        app: &AppHandle,
        profile: &ProfileInput,
        tabs: bool,
    ) -> CmdResult<AcquiredSsh> {
        let profile_id = profile.id.clone();
        let route = ssh::profile_route(profile).await?;

        if let Some(reused) = self.try_reuse(app, &profile_id, &route, tabs) {
            return Ok(reused);
        }

        // Serialize cold connects per profile so concurrent calls do not spawn duplicate SSH handshakes.
        let start_epoch = self.epoch.load(Ordering::SeqCst);
        let lock = self.profile_lock(&profile_id);
        let res = {
            let _guard = lock.lock().await;

            if self.epoch.load(Ordering::SeqCst) != start_epoch || !crate::vault::is_unlocked() {
                Err("err.broker.denied".into())
            } else if let Some(reused) = self.try_reuse(app, &profile_id, &route, tabs) {
                Ok(reused)
            } else {
                // 3. Open a fresh headless SSH connection via vault secrets + strict known_hosts
                let ssh_state = app.state::<SshState>();
                match ssh::connect_profile_headless(app, profile.clone()).await {
                    Err(e) => Err(e),
                    Ok(conn_id) => {
                        if self.epoch.load(Ordering::SeqCst) != start_epoch
                            || !crate::vault::is_unlocked()
                        {
                            spawn_disconnect(app, conn_id);
                            Err("err.broker.denied".into())
                        } else {
                            match ssh_state.handle(&conn_id) {
                                Err(e) => {
                                    spawn_disconnect(app, conn_id);
                                    Err(e)
                                }
                                Ok(handle) => {
                                    // Evict any replaced entry for this profile or oldest pooled connection if over capacity
                                    let conn =
                                        PooledConn::new(profile_id.clone(), route, Instant::now());
                                    let in_use = Some(conn.enter());
                                    let to_close = self.insert_owned(conn_id.clone(), conn);
                                    for old_cid in to_close {
                                        spawn_disconnect(app, old_cid);
                                    }
                                    Ok(AcquiredSsh {
                                        conn_id,
                                        handle,
                                        reused_tab: false,
                                        in_use,
                                    })
                                }
                            }
                        }
                    }
                }
            }
        };
        drop(lock);
        self.prune_connecting(&profile_id);
        res
    }

    /// Evicts a dead/failed broker-owned connection for `profile_id` and disconnects it cleanly.
    pub(crate) fn evict(&self, app: &AppHandle, profile_id: &str, conn_id: &str) {
        if let Some(cid) = self.evict_entry(profile_id, conn_id) {
            spawn_disconnect(app, cid);
        }
    }

    /// Counts non-expired pooled connections without silently dropping entries without disconnecting them.
    pub fn active_count(&self) -> usize {
        let now = Instant::now();
        let map = self.owned.lock().unwrap();
        map.values().filter(|v| !v.expired(now)).count()
    }

    /// Actively removes and disconnects idle broker-owned connections past `IDLE_TTL`.
    pub async fn sweep_expired(&self, app: &AppHandle) -> usize {
        let expired = self.take_expired(Instant::now());
        let count = expired.len();
        for cid in expired {
            let _ = ssh::ssh_disconnect(app.clone(), cid).await;
        }
        self.connecting
            .lock()
            .unwrap()
            .retain(|_, v| Arc::strong_count(v) > 1);
        count
    }

    /// Disconnects every broker-owned connection (never closes user-opened terminal tabs).
    pub fn drain_all(&self, app: &AppHandle) {
        for (cid, conn) in self.drain_entries() {
            if !conn.is_writing() {
                spawn_disconnect(app, cid);
                continue;
            }
            let app = app.clone();
            tauri::async_runtime::spawn(async move {
                let until = Instant::now() + WRITE_GRACE;
                while conn.is_writing() && Instant::now() < until {
                    tokio::time::sleep(Duration::from_millis(100)).await;
                }
                spawn_disconnect(&app, cid);
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pool_capacity_eviction_expiry_evict_pruning_and_drain_epoch() {
        let pool = BrokerPool::default();
        let base = Instant::now();
        let conn = |profile: &str, at| PooledConn::new(profile.into(), Vec::new(), at);

        // Fill up to MAX_POOLED_CONNS (8) with monotonically increasing timestamps
        for i in 0..MAX_POOLED_CONNS {
            let evicted = pool.insert_owned(
                format!("c{i}"),
                conn(
                    &format!("p{i}"),
                    base - Duration::from_secs((MAX_POOLED_CONNS - i) as u64),
                ),
            );
            assert!(evicted.is_empty());
        }
        assert_eq!(pool.active_count(), MAX_POOLED_CONNS);
        assert!(pool.is_owned_conn("c0"));
        assert!(!pool.is_owned_conn("user-tab"));

        // Inserting a 9th distinct profile evicts the oldest entry (p0 / c0)
        let evicted = pool.insert_owned("c8".into(), conn("p8", base));
        assert_eq!(evicted, vec!["c0".to_string()]);
        assert!(!pool.is_owned_conn("c0"));
        assert!(pool.is_owned_conn("c8"));

        // Replacing an existing profile returns its prior conn_id
        let replaced = pool.insert_owned("c8-new".into(), conn("p8", base));
        assert_eq!(replaced, vec!["c8".to_string()]);

        // evict_entry only removes when conn_id matches
        assert_eq!(pool.evict_entry("p8", "wrong-id"), None);
        assert!(pool.is_owned_conn("c8-new"));
        assert_eq!(pool.evict_entry("p8", "c8-new"), Some("c8-new".into()));
        assert!(!pool.is_owned_conn("c8-new"));

        // active_count excludes entries past IDLE_TTL and take_expired sweeps them
        pool.owned.lock().unwrap().insert(
            "c-stale".into(),
            conn("stale", base - IDLE_TTL - Duration::from_secs(10)),
        );
        assert_eq!(pool.active_count(), MAX_POOLED_CONNS - 1);
        let expired = pool.take_expired(Instant::now());
        assert_eq!(expired, vec!["c-stale".to_string()]);

        // connecting map prunes unreferenced profile locks while keeping held locks
        let held = pool.profile_lock("busy-profile");
        let temp = pool.profile_lock("idle-profile");
        drop(temp);
        pool.prune_connecting("idle-profile");
        pool.prune_connecting("busy-profile");
        {
            let map = pool.connecting.lock().unwrap();
            assert!(!map.contains_key("idle-profile"));
            assert!(map.contains_key("busy-profile"));
        }

        // drain_entries bumps epoch, drains owned, and preserves held connecting lock
        let epoch_before = pool.epoch.load(Ordering::SeqCst);
        let drained = pool.drain_entries();
        assert_eq!(drained.len(), MAX_POOLED_CONNS - 1);
        let conn = &drained[0].1;
        let user = conn.enter();
        let writing = user.writing();
        drop(user);
        assert!(conn.is_writing());
        drop(writing);
        assert!(!conn.is_writing());
        assert_eq!(pool.epoch.load(Ordering::SeqCst), epoch_before + 1);
        assert_eq!(pool.active_count(), 0);
        assert!(pool.connecting.lock().unwrap().contains_key("busy-profile"));
        drop(held);
        pool.prune_connecting("busy-profile");
        assert!(pool.connecting.lock().unwrap().is_empty());
    }

    #[test]
    fn a_connection_in_use_is_not_closed_and_its_idle_time_counts_from_release() {
        let pool = BrokerPool::default();
        let long_ago = Instant::now() - IDLE_TTL * 2;
        let mut users = Vec::new();
        for i in 0..MAX_POOLED_CONNS {
            let conn = PooledConn::new(format!("p{i}"), Vec::new(), long_ago);
            users.push(conn.enter());
            assert!(pool.insert_owned(format!("c{i}"), conn).is_empty());
        }
        assert!(pool.take_expired(Instant::now()).is_empty());
        // Over capacity, but nothing is idle
        let ninth = PooledConn::new("p8".into(), Vec::new(), Instant::now());
        assert!(pool.insert_owned("c8".into(), ninth).is_empty());

        drop(users.remove(0));
        assert!(pool.take_expired(Instant::now()).is_empty());
        assert_eq!(pool.take_expired(Instant::now() + IDLE_TTL).len(), 2); // c0 and the unused c8

        // Evicted while another call uses it: closed only after that
        assert_eq!(pool.evict_entry("p1", "c1"), None);
        assert!(pool.take_expired(Instant::now()).is_empty());
        drop(users.remove(0));
        assert_eq!(pool.take_expired(Instant::now()), ["c1"]);
    }
}
