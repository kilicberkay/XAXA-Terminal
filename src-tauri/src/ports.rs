//! Local-only inspection of listening localhost TCP ports owned by a terminal's shell
//! or its descendant processes.
//!
//! On Linux this reads `/proc` directly (zero external binaries spawned).
//! On other platforms it returns an empty map gracefully.

#[cfg(target_os = "linux")]
use std::collections::BTreeSet;
use std::collections::{HashMap, HashSet, VecDeque};

use tauri::State;

use crate::term::Terminals;
use crate::types::CmdResult;

/// Maximum number of terminal IDs accepted per call (keeps work bounded).
const MAX_TERM_IDS: usize = 64;
/// Maximum number of descendant PIDs walked per terminal (guards against runaway process trees).
#[cfg(target_os = "linux")]
const MAX_DESCENDANTS: usize = 512;

/// Whether local listening-port scanning is implemented on this OS (avoids dead polling IPC on unsupported platforms).
#[tauri::command]
pub fn local_ports_supported() -> bool {
    cfg!(target_os = "linux")
}

/// Returns listening localhost TCP ports for each requested local terminal (and its descendants).
/// Only terminal IDs with at least one listening port are included in the returned map.
#[tauri::command]
pub async fn local_listening_ports(
    terms: State<'_, Terminals>,
    term_ids: Vec<String>,
) -> CmdResult<HashMap<String, Vec<u16>>> {
    let pairs: Vec<(String, u32)> = term_ids
        .into_iter()
        .take(MAX_TERM_IDS)
        .filter_map(|id| terms.pid(&id).map(|pid| (id, pid)))
        .collect();
    if pairs.is_empty() {
        return Ok(HashMap::new());
    }
    tokio::task::spawn_blocking(move || scan_ports_for_pids(&pairs))
        .await
        .map_err(|e| e.to_string())
}

#[cfg(target_os = "linux")]
fn scan_ports_for_pids(pairs: &[(String, u32)]) -> HashMap<String, Vec<u16>> {
    let mut inode_to_port = HashMap::new();
    if let Ok(tcp) = std::fs::read_to_string("/proc/net/tcp") {
        parse_proc_net_tcp(&tcp, false, &mut inode_to_port);
    }
    if let Ok(tcp6) = std::fs::read_to_string("/proc/net/tcp6") {
        parse_proc_net_tcp(&tcp6, true, &mut inode_to_port);
    }
    if inode_to_port.is_empty() {
        return HashMap::new();
    }

    // Lazy fallback ppid map if `/proc/<pid>/task/*/children` is unavailable on this kernel.
    let mut ppid_children: Option<HashMap<u32, Vec<u32>>> = None;
    let mut out = HashMap::new();

    for (term_id, root_pid) in pairs {
        let pids = linux_descendants(*root_pid, &mut ppid_children);
        let mut ports = BTreeSet::new();
        for pid in pids {
            collect_pid_listening_ports(pid, &inode_to_port, &mut ports);
        }
        if !ports.is_empty() {
            out.insert(term_id.clone(), ports.into_iter().collect());
        }
    }
    out
}

#[cfg(not(target_os = "linux"))]
fn scan_ports_for_pids(_pairs: &[(String, u32)]) -> HashMap<String, Vec<u16>> {
    HashMap::new()
}

/// Collects `root_pid` and its descendants via `/proc/<pid>/task/*/children`, falling back to
/// a `/proc/<pid>/stat` parent-PID scan if the kernel lacks `CONFIG_PROC_CHILDREN`.
#[cfg(target_os = "linux")]
fn linux_descendants(
    root_pid: u32,
    fallback_children: &mut Option<HashMap<u32, Vec<u32>>>,
) -> Vec<u32> {
    if let Some(pids) = linux_descendants_via_task_children(root_pid) {
        return pids;
    }
    let children = fallback_children.get_or_insert_with(scan_proc_ppid_map);
    collect_descendants(root_pid, children, MAX_DESCENDANTS)
}

#[cfg(target_os = "linux")]
fn linux_descendants_via_task_children(root_pid: u32) -> Option<Vec<u32>> {
    let mut visited = HashSet::new();
    let mut queue = VecDeque::new();
    let mut result = Vec::new();
    visited.insert(root_pid);
    queue.push_back(root_pid);

    while let Some(pid) = queue.pop_front() {
        result.push(pid);
        if result.len() >= MAX_DESCENDANTS {
            break;
        }
        let task_dir = format!("/proc/{pid}/task");
        let Ok(entries) = std::fs::read_dir(&task_dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let children_path = entry.path().join("children");
            match std::fs::read_to_string(&children_path) {
                Ok(content) => {
                    for child in parse_children_list(&content) {
                        if visited.insert(child) {
                            queue.push_back(child);
                        }
                    }
                }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                    // Only treat as missing CONFIG_PROC_CHILDREN if the root thread itself lacks `children`
                    // while `/proc/<root_pid>` still exists (a transient worker thread exiting must not abort).
                    if pid == root_pid
                        && entry.file_name().to_str() == Some(&root_pid.to_string())
                        && std::path::Path::new(&format!("/proc/{root_pid}")).is_dir()
                    {
                        return None;
                    }
                }
                Err(_) => {}
            }
        }
    }
    Some(result)
}

#[cfg(target_os = "linux")]
fn scan_proc_ppid_map() -> HashMap<u32, Vec<u32>> {
    let mut children: HashMap<u32, Vec<u32>> = HashMap::new();
    let Ok(entries) = std::fs::read_dir("/proc") else {
        return children;
    };
    for entry in entries.flatten() {
        let Some(pid) = entry
            .file_name()
            .to_str()
            .and_then(|s| s.parse::<u32>().ok())
        else {
            continue;
        };
        let stat_path = entry.path().join("stat");
        if let Ok(stat) = std::fs::read_to_string(stat_path)
            && let Some(ppid) = parse_stat_ppid(&stat)
        {
            children.entry(ppid).or_default().push(pid);
        }
    }
    children
}

#[cfg(target_os = "linux")]
fn collect_pid_listening_ports(
    pid: u32,
    inode_to_port: &HashMap<u64, u16>,
    out: &mut BTreeSet<u16>,
) {
    let fd_dir = format!("/proc/{pid}/fd");
    let Ok(entries) = std::fs::read_dir(&fd_dir) else {
        return;
    };
    for entry in entries.flatten() {
        if let Ok(target) = std::fs::read_link(entry.path())
            && let Some(s) = target.to_str()
            && let Some(inode) = parse_socket_inode(s)
            && let Some(&port) = inode_to_port.get(&inode)
        {
            out.insert(port);
        }
    }
}

/// Parses `/proc/net/tcp` or `/proc/net/tcp6` and inserts `(socket_inode -> port)` for
/// sockets in LISTEN state (`0A`) bound to localhost or wildcard (`0.0.0.0`, `127.*`, `::`, `::1`).
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub(crate) fn parse_proc_net_tcp(content: &str, ipv6: bool, out: &mut HashMap<u64, u16>) {
    for line in content.lines().skip(1) {
        let mut fields = line.split_whitespace();
        let _sl = fields.next();
        let Some(local_addr) = fields.next() else {
            continue;
        };
        let _rem_addr = fields.next();
        let Some(state) = fields.next() else {
            continue;
        };
        // 0A = TCP_LISTEN
        if !state.eq_ignore_ascii_case("0A") {
            continue;
        }
        // Fields 4..9: tx_queue:rx_queue, tr:tm->when, retrnsmt, uid, timeout, inode
        let Some(inode_str) = fields.nth(5) else {
            continue;
        };
        let Ok(inode) = inode_str.parse::<u64>() else {
            continue;
        };
        if inode == 0 {
            continue;
        }
        let Some((ip_hex, port_hex)) = local_addr.split_once(':') else {
            continue;
        };
        if !is_local_bind_addr(ip_hex, ipv6) {
            continue;
        }
        let Ok(port) = u16::from_str_radix(port_hex, 16) else {
            continue;
        };
        if port > 0 {
            out.insert(inode, port);
        }
    }
}

/// True if the hex address from `/proc/net/tcp{,6}` is a loopback or wildcard bind address.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn is_local_bind_addr(ip_hex: &str, ipv6: bool) -> bool {
    if !ipv6 {
        // 8 hex chars representing a 32-bit little-endian (on LE) or big-endian IPv4 address.
        if ip_hex.len() != 8 {
            return false;
        }
        let Ok(val) = u32::from_str_radix(ip_hex, 16) else {
            return false;
        };
        if val == 0 {
            return true; // 0.0.0.0
        }
        let bytes = val.to_ne_bytes();
        bytes[0] == 127 // 127.0.0.0/8 (127.0.0.1 is 0100007F on LE -> bytes[0] == 127)
    } else {
        if ip_hex.len() != 32 || !ip_hex.bytes().all(|b| b.is_ascii_hexdigit()) {
            return false;
        }
        // :: (all zeros)
        if ip_hex.bytes().all(|b| b == b'0') {
            return true;
        }
        // Parse 4 x 32-bit words in host byte order (how Linux formats /proc/net/tcp6)
        let mut words = [0u32; 4];
        for (i, w) in words.iter_mut().enumerate() {
            let Ok(v) = u32::from_str_radix(&ip_hex[i * 8..(i + 1) * 8], 16) else {
                return false;
            };
            *w = v;
        }
        let mut bytes = [0u8; 16];
        for (i, w) in words.iter().enumerate() {
            bytes[i * 4..(i + 1) * 4].copy_from_slice(&w.to_ne_bytes());
        }
        // ::1
        if bytes[..15].iter().all(|&b| b == 0) && bytes[15] == 1 {
            return true;
        }
        // ::ffff:0.0.0.0 or ::ffff:127.x.x.x (IPv4-mapped IPv6)
        if bytes[..10].iter().all(|&b| b == 0) && bytes[10] == 0xff && bytes[11] == 0xff {
            return bytes[12..16] == [0, 0, 0, 0] || bytes[12] == 127;
        }
        false
    }
}

/// Parses a `/proc/<pid>/fd/*` symlink target like `"socket:[12345]"` -> `Some(12345)`.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub(crate) fn parse_socket_inode(link_target: &str) -> Option<u64> {
    let inner = link_target.strip_prefix("socket:[")?.strip_suffix(']')?;
    inner.parse::<u64>().ok()
}

/// Parses space-separated child PIDs from `/proc/<pid>/task/<tid>/children`.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub(crate) fn parse_children_list(content: &str) -> Vec<u32> {
    content
        .split_whitespace()
        .filter_map(|s| s.parse::<u32>().ok())
        .collect()
}

/// Parses the parent PID (4th field) from `/proc/<pid>/stat`, safely handling comm names
/// that contain spaces or parentheses.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub(crate) fn parse_stat_ppid(stat: &str) -> Option<u32> {
    let close = stat.rfind(')')?;
    let rest = stat.get(close + 1..)?;
    // After ')': <state> <ppid> ...
    let mut fields = rest.split_whitespace();
    let _state = fields.next()?;
    fields.next()?.parse::<u32>().ok()
}

/// BFS over a parent -> children PID map starting at `root_pid`, capped at `max_pids`.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub(crate) fn collect_descendants(
    root_pid: u32,
    children: &HashMap<u32, Vec<u32>>,
    max_pids: usize,
) -> Vec<u32> {
    let mut visited = HashSet::new();
    let mut queue = VecDeque::new();
    let mut result = Vec::new();
    visited.insert(root_pid);
    queue.push_back(root_pid);
    while let Some(pid) = queue.pop_front() {
        result.push(pid);
        if result.len() >= max_pids {
            break;
        }
        if let Some(kids) = children.get(&pid) {
            for &kid in kids {
                if visited.insert(kid) {
                    queue.push_back(kid);
                }
            }
        }
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_proc_net_tcp_listen_localhost_and_wildcard_only() {
        // 0100007F:0BB8 = 127.0.0.1:3000 (on LE), 00000000:1435 = 0.0.0.0:5173
        // 0A000001:1F90 = 1.0.0.10:8080 (non-localhost -> skipped)
        // State 01 = ESTABLISHED -> skipped
        let sample = "\
  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 0100007F:0BB8 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 10001 1 0000 100 0 0 10 0
   1: 00000000:1435 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 10002 1 0000 100 0 0 10 0
   2: 0100007F:1F90 0100007F:C350 01 00000000:00000000 00:00000000 00000000  1000        0 10003 1 0000 100 0 0 10 0
   3: 0A000001:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 10004 1 0000 100 0 0 10 0
   4: 0100007F:0000 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 10005 1 0000 100 0 0 10 0
";
        let mut map = HashMap::new();
        parse_proc_net_tcp(sample, false, &mut map);
        assert_eq!(map.get(&10001), Some(&3000));
        assert_eq!(map.get(&10002), Some(&5173));
        assert_eq!(map.get(&10003), None); // ESTABLISHED
        assert_eq!(map.get(&10004), None); // non-localhost bind
        assert_eq!(map.get(&10005), None); // port 0
    }

    #[test]
    fn parses_proc_net_tcp6_loopback_and_wildcard() {
        // ::1 on LE is 00000000000000000000000001000000
        // :: is 00000000000000000000000000000000
        // ::ffff:127.0.0.1 on LE is 0000000000000000FFFF00000100007F
        let sample = "\
  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 00000000000000000000000001000000:1F40 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 20001 1 0
   1: 00000000000000000000000000000000:1435 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 20002 1 0
   2: 0000000000000000FFFF00000100007F:0BB9 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 20003 1 0
   3: 20010DB8000000000000000000000001:0BB8 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 20004 1 0
";
        let mut map = HashMap::new();
        parse_proc_net_tcp(sample, true, &mut map);
        assert_eq!(map.get(&20001), Some(&8000));
        assert_eq!(map.get(&20002), Some(&5173));
        assert_eq!(map.get(&20003), Some(&3001));
        assert_eq!(map.get(&20004), None); // global IPv6 address
    }

    #[test]
    fn malformed_proc_net_tcp_lines_are_skipped() {
        // A 32-byte non-ASCII string whose multibyte character crosses the 8-byte word boundary.
        let ip = format!("0000000é{}", "0".repeat(23));
        assert_eq!(ip.len(), 32);
        let sample = format!(
            "  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n   0: {ip}:1F90 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 30001 1 0\n   1: 0000000000000000000000000000000G:1F90 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 30002 1 0\n"
        );
        let mut map = HashMap::new();
        parse_proc_net_tcp(&sample, true, &mut map);
        assert!(map.is_empty());
    }

    #[test]
    fn parses_socket_inode_and_stat_ppid() {
        assert_eq!(parse_socket_inode("socket:[987654]"), Some(987654));
        assert_eq!(parse_socket_inode("pipe:[123]"), None);
        assert_eq!(parse_socket_inode("socket:[abc]"), None);
        assert_eq!(parse_socket_inode("/dev/pts/1"), None);

        assert_eq!(parse_stat_ppid("42 (bash) S 10 42 42 0"), Some(10));
        assert_eq!(parse_stat_ppid("99 (my (weird) proc) R 42 99 99"), Some(42));
        assert_eq!(parse_stat_ppid("broken"), None);
    }

    #[test]
    fn collects_descendants_safely_with_cycles_and_cap() {
        let mut map = HashMap::new();
        map.insert(10, vec![20, 30]);
        map.insert(20, vec![40, 10]); // cycle back to root
        map.insert(30, vec![50]);
        assert_eq!(collect_descendants(10, &map, 100), vec![10, 20, 30, 40, 50]);
        assert_eq!(collect_descendants(10, &map, 3), vec![10, 20, 30]);
    }

    #[test]
    fn parses_children_list() {
        assert_eq!(parse_children_list("101 202\n303 "), vec![101, 202, 303]);
        assert!(parse_children_list("").is_empty());
    }
}
