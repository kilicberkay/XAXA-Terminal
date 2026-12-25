//! Warm SSH connection pool & live tab reuse for the XAXA Agent Broker.
//!
//! Priority order for resolving an SSH connection for a profile:
//! 1. Reuse an already-connected live XAXA user tab (`SshState::find_by_profile` excluding broker-owned IDs) —
//!    zero handshake latency, automatically reuses 2FA / ProxyJump sessions that the user already authenticated.
//! 2. Reuse a live broker-owned pooled SSH connection (warm for 10 minutes idle, max 8 entries).
//! 3. Open a headless SSH connection via `ssh::connect_profile_headless` using vault secrets
//!    and strict `known_hosts` verification (never silently trusts unknown host keys), serialized per profile.

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use tauri::{AppHandle, Manager};

use crate::profiles::ProfileInput;
use crate::ssh::{self, SshHandle, SshState};
use crate::types::CmdResult;

const MAX_POOLED_CONNS: usize = 8;
const IDLE_TTL: Duration = Duration::from_secs(10 * 60);

struct PooledConn {
    conn_id: String,
    last_used: Instant,
}

#[derive(Default)]
pub struct BrokerPool {
    owned: Mutex<HashMap<String, PooledConn>>,
    connecting: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    epoch: AtomicU64,
}

pub(crate) struct AcquiredSsh {
    pub(crate) conn_id: String,
    pub(crate) handle: Arc<SshHandle>,
    pub(crate) reused_tab: bool,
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
        if map.get(profile_id).is_some_and(|v| Arc::strong_count(v) == 1) {
            map.remove(profile_id);
        }
    }

    #[cfg(test)]
    fn is_owned_conn(&self, conn_id: &str) -> bool {
        self.owned
            .lock()
            .unwrap()
            .values()
            .any(|v| v.conn_id == conn_id)
    }

    fn take_expired(&self, now: Instant) -> Vec<String> {
        let mut map = self.owned.lock().unwrap();
        let keys: Vec<String> = map
            .iter()
            .filter(|(_, v)| now.saturating_duration_since(v.last_used) >= IDLE_TTL)
            .map(|(k, _)| k.clone())
            .collect();
        let mut out = Vec::with_capacity(keys.len());
        for k in keys {
            if let Some(old) = map.remove(&k) {
                out.push(old.conn_id);
            }
        }
        out
    }

    fn insert_owned(&self, profile_id: String, conn_id: String, now: Instant) -> Vec<String> {
        let mut to_close = Vec::new();
        let mut map = self.owned.lock().unwrap();
        if map.len() >= MAX_POOLED_CONNS
            && !map.contains_key(&profile_id)
            && let Some(oldest_key) = map
                .iter()
                .min_by_key(|(_, v)| v.last_used)
                .map(|(k, _)| k.clone())
            && let Some(old) = map.remove(&oldest_key)
        {
            to_close.push(old.conn_id);
        }
        if let Some(replaced) = map.insert(
            profile_id,
            PooledConn {
                conn_id: conn_id.clone(),
                last_used: now,
            },
        ) && replaced.conn_id != conn_id
        {
            to_close.push(replaced.conn_id);
        }
        to_close
    }

    fn evict_entry(&self, profile_id: &str, conn_id: &str) -> Option<String> {
        let mut map = self.owned.lock().unwrap();
        if map.get(profile_id).is_some_and(|e| e.conn_id == conn_id) {
            map.remove(profile_id).map(|e| e.conn_id)
        } else {
            None
        }
    }

    fn drain_entries(&self) -> Vec<String> {
        self.epoch.fetch_add(1, Ordering::SeqCst);
        let ids: Vec<String> = {
            let mut map = self.owned.lock().unwrap();
            map.drain().map(|(_, v)| v.conn_id).collect()
        };
        self.connecting
            .lock()
            .unwrap()
            .retain(|_, v| Arc::strong_count(v) > 1);
        ids
    }

    /// Attempts to return an already-connected live user tab or broker-owned pooled connection.
    /// Evicts and disconnects any expired or closed pooled connection.
    fn try_reuse(&self, app: &AppHandle, profile_id: &str) -> Option<AcquiredSsh> {
        let ssh_state = app.state::<SshState>();

        // 1. Prefer an already-open live user tab (not owned by the broker pool).
        // Snapshot broker-owned IDs before locking `SshState::conns` to avoid nested mutex locks.
        let owned_ids: HashSet<String> = self
            .owned
            .lock()
            .unwrap()
            .values()
            .map(|v| v.conn_id.clone())
            .collect();
        if let Some((cid, handle)) =
            ssh_state.find_live_handle_by_profile(profile_id, |id| owned_ids.contains(id))
        {
            return Some(AcquiredSsh {
                conn_id: cid,
                handle,
                reused_tab: true,
            });
        }

        // 2. Check broker-owned warm pool.
        let mut expired_to_close: Vec<String> = Vec::new();
        let candidate_cid = {
            let mut map = self.owned.lock().unwrap();
            // Sweep any expired entries and disconnect them instead of leaking in SshState.
            let expired_keys: Vec<String> = map
                .iter()
                .filter(|(_, v)| v.last_used.elapsed() >= IDLE_TTL)
                .map(|(k, _)| k.clone())
                .collect();
            for k in expired_keys {
                if let Some(old) = map.remove(&k) {
                    expired_to_close.push(old.conn_id);
                }
            }
            if let Some(entry) = map.get_mut(profile_id) {
                entry.last_used = Instant::now();
                Some(entry.conn_id.clone())
            } else {
                None
            }
        };
        for cid in expired_to_close {
            spawn_disconnect(app, cid);
        }

        if let Some(cid) = candidate_cid {
            match ssh_state.handle(&cid) {
                Ok(handle) if !handle.is_closed() => {
                    return Some(AcquiredSsh {
                        conn_id: cid,
                        handle,
                        reused_tab: false,
                    });
                }
                _ => {
                    self.evict(app, profile_id, &cid);
                }
            }
        }
        None
    }

    /// Returns a warm `SshHandle` for `profile`, preferring a live user tab, then a broker-pooled
    /// connection, and finally opening a new headless connection via the vault (serialized per profile).
    pub(crate) async fn acquire_ssh(
        &self,
        app: &AppHandle,
        profile: ProfileInput,
    ) -> CmdResult<AcquiredSsh> {
        let profile_id = profile.id.clone();

        if let Some(reused) = self.try_reuse(app, &profile_id) {
            return Ok(reused);
        }

        // Serialize cold connects per profile so concurrent calls do not spawn duplicate SSH handshakes.
        let start_epoch = self.epoch.load(Ordering::SeqCst);
        let lock = self.profile_lock(&profile_id);
        let res = {
            let _guard = lock.lock().await;

            if self.epoch.load(Ordering::SeqCst) != start_epoch || !crate::vault::is_unlocked() {
                Err("err.broker.denied".into())
            } else if let Some(reused) = self.try_reuse(app, &profile_id) {
                Ok(reused)
            } else {
                // 3. Open a fresh headless SSH connection via vault secrets + strict known_hosts
                let ssh_state = app.state::<SshState>();
                match ssh::connect_profile_headless(app, profile).await {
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
                                    let to_close = self.insert_owned(
                                        profile_id.clone(),
                                        conn_id.clone(),
                                        Instant::now(),
                                    );
                                    for old_cid in to_close {
                                        spawn_disconnect(app, old_cid);
                                    }
                                    Ok(AcquiredSsh {
                                        conn_id,
                                        handle,
                                        reused_tab: false,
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
        let map = self.owned.lock().unwrap();
        map.values()
            .filter(|v| v.last_used.elapsed() < IDLE_TTL)
            .count()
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
        for cid in self.drain_entries() {
            spawn_disconnect(app, cid);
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

        // Fill up to MAX_POOLED_CONNS (8) with monotonically increasing timestamps
        for i in 0..MAX_POOLED_CONNS {
            let evicted = pool.insert_owned(
                format!("p{i}"),
                format!("c{i}"),
                base - Duration::from_secs((MAX_POOLED_CONNS - i) as u64),
            );
            assert!(evicted.is_empty());
        }
        assert_eq!(pool.active_count(), MAX_POOLED_CONNS);
        assert!(pool.is_owned_conn("c0"));
        assert!(!pool.is_owned_conn("user-tab"));

        // Inserting a 9th distinct profile evicts the oldest entry (p0 / c0)
        let evicted = pool.insert_owned("p8".into(), "c8".into(), base);
        assert_eq!(evicted, vec!["c0".to_string()]);
        assert!(!pool.is_owned_conn("c0"));
        assert!(pool.is_owned_conn("c8"));

        // Replacing an existing profile returns its prior conn_id
        let replaced = pool.insert_owned("p8".into(), "c8-new".into(), base);
        assert_eq!(replaced, vec!["c8".to_string()]);

        // evict_entry only removes when conn_id matches
        assert_eq!(pool.evict_entry("p8", "wrong-id"), None);
        assert!(pool.is_owned_conn("c8-new"));
        assert_eq!(pool.evict_entry("p8", "c8-new"), Some("c8-new".into()));
        assert!(!pool.is_owned_conn("c8-new"));

        // active_count excludes entries past IDLE_TTL and take_expired sweeps them
        pool.owned.lock().unwrap().insert(
            "stale".into(),
            PooledConn {
                conn_id: "c-stale".into(),
                last_used: base - IDLE_TTL - Duration::from_secs(10),
            },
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
        assert_eq!(pool.epoch.load(Ordering::SeqCst), epoch_before + 1);
        assert_eq!(pool.active_count(), 0);
        assert!(pool.connecting.lock().unwrap().contains_key("busy-profile"));
        drop(held);
        pool.prune_connecting("busy-profile");
        assert!(pool.connecting.lock().unwrap().is_empty());
    }
}
