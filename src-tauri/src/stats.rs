//! Server status: runs a fixed command over an exec channel on the connection and parses the /proc output.
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Mutex;
use std::time::Duration;

use russh::{Channel, ChannelMsg, client::Msg};
use serde::Serialize;
use tauri::State;

use crate::ssh::SshState;
use crate::types::CmdResult;

const TIMEOUT: Duration = Duration::from_secs(5);
const LIST_TIMEOUT: Duration = Duration::from_secs(8);
/// /proc/mounts and df can be long on servers with many mount points (k8s/docker).
const OUTPUT_LIMIT: usize = 256 * 1024;
const LIST_OUTPUT_LIMIT: usize = 1024 * 1024;
const FAILED: &str = "err.stats.failed";
const MAX_DISKS: usize = 8;
const MAX_PORTS: usize = 12;
const MAX_CONTAINERS: usize = 200;
const MAX_SERVICES: usize = 200;

/// Fixed command (no user input). Since the user's login shell may be fish/csh,
/// everything runs inside `sh -c`; sections are separated by `@@name` lines. In containers the root (`/`) may be
/// overlay: of the overlay mounts only `/` is taken.
/// ponytail: limited to Linux /proc. Limit: other operating systems. Upgrade: when stats are requested for another remote OS.
/// shortcut: `df -l -x` is GNU-specific (avoids hanging on network mounts); BusyBox etc. show only `/`.
const STATS_CMD: &str = "env LC_ALL=C sh -c 'if [ ! -r /proc/stat ]; then \
case \"$(uname -s 2>/dev/null)\" in Linux|\"\") ;; *) echo @@unsupported; exit 0 ;; esac; fi; \
echo @@host; cat /proc/sys/kernel/hostname; \
echo @@load; cat /proc/loadavg; echo @@uptime; cat /proc/uptime; \
echo @@mem; grep -E \"^(MemTotal|MemAvailable|MemFree|Buffers|Cached):\" /proc/meminfo; \
echo @@cores; nproc 2>/dev/null || grep -c ^processor /proc/cpuinfo; echo @@stat; head -n 1 /proc/stat; \
echo @@net; cat /proc/net/dev; echo @@who; who 2>/dev/null; \
echo @@mounts; grep -E \"^/dev/| zfs |^overlay / \" /proc/mounts; \
echo @@df; df -kPl -x tmpfs -x devtmpfs -x squashfs 2>/dev/null || df -kP / 2>/dev/null";

/// Added for the open panel only: `ss -p` looks through every process and took most of the command's time.
const PORTS_CMD: &str =
    "; echo @@ports; (ss -tlnpH 2>/dev/null || ss -tlnH 2>/dev/null) | head -n 40";

fn stats_cmd(ports: bool) -> String {
    [STATS_CMD, if ports { PORTS_CMD } else { "" }, "'"].concat()
}

/// Fixed read-only command: checks docker then podman, prints runtime marker + tab-delimited container rows.
const CONTAINERS_CMD: &str = "env LC_ALL=C sh -c '\
if command -v docker >/dev/null 2>&1; then \
  out=$(docker ps -a --format \"{{.ID}}\\t{{.Names}}\\t{{.Image}}\\t{{.State}}\\t{{.Status}}\\t{{.Ports}}\" 2>/dev/null) && { echo @@runtime:docker; [ -n \"$out\" ] && printf \"%s\\n\" \"$out\" | head -n 200; exit 0; }; \
  why=$(docker ps 2>&1 >/dev/null | head -n 1); \
fi; \
if command -v podman >/dev/null 2>&1; then \
  out=$(podman ps -a --format \"{{.ID}}\\t{{.Names}}\\t{{.Image}}\\t{{.State}}\\t{{.Status}}\\t{{.Ports}}\" 2>/dev/null) && { echo @@runtime:podman; [ -n \"$out\" ] && printf \"%s\\n\" \"$out\" | head -n 200; exit 0; }; \
  why=${why:-$(podman ps 2>&1 >/dev/null | head -n 1)}; \
fi; \
[ -z \"$why\" ] || printf \"@@error:%s\\n\" \"$why\"'";

/// Fixed read-only command: lists systemd service units if systemctl is installed and reachable.
const SERVICES_CMD: &str = "env LC_ALL=C sh -c 'command -v systemctl >/dev/null 2>&1 && systemctl list-units --type=service --all --no-pager --no-legend --plain 2>/dev/null || true'";

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ServerStats {
    pub hostname: String,
    pub cpu: Option<f64>,
    pub cores: u32,
    pub load1: f64,
    pub mem_total: u64,
    pub mem_used: u64,
    /// bytes/s; None on the first call or after a counter reset
    pub net_rx: Option<f64>,
    pub net_tx: Option<f64>,
    pub uptime: u64,
    pub users: Vec<UserSessions>,
    pub disks: Vec<Disk>,
    #[serde(default)]
    pub ports: Vec<ListeningPort>,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ListeningPort {
    pub port: u16,
    pub bind: String,
    pub process: Option<String>,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct UserSessions {
    pub name: String,
    pub sessions: u32,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct Disk {
    pub mount: String,
    pub total: u64,
    pub used: u64,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ContainerInfo {
    pub id: String,
    pub name: String,
    pub image: String,
    pub state: String,
    pub status: String,
    pub ports: String,
    pub runtime: String,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ServiceInfo {
    pub unit: String,
    pub load: String,
    pub active: String,
    pub sub: String,
    pub description: String,
}

/// Counters for rate calculation; the remote /proc/uptime is the clock (independent of network latency).
#[derive(Clone, Copy, Debug, PartialEq)]
struct Sample {
    cpu_total: u64,
    cpu_idle: u64,
    rx: u64,
    tx: u64,
    at: f64,
}

#[derive(Default)]
pub struct StatsState {
    prev: Mutex<HashMap<String, Sample>>,
    /// Connections whose last answer came from something else than the command (no `@@` marker)
    foreign: Mutex<HashSet<String>>,
}

impl StatsState {
    /// The server cannot run the command (cmd.exe, a router). Once is not enough to say so: a busy server may fail to
    /// start it. A server that sent its status before can run it.
    fn unsupported(&self, conn_id: &str, out: &CmdResult<Vec<u8>>) -> bool {
        let mut foreign = self.foreign.lock().unwrap();
        if !matches!(out, Ok(out) if !out.windows(2).any(|w| w == b"@@")) {
            foreign.remove(conn_id);
            return false;
        }
        !foreign.insert(conn_id.to_string()) && !self.prev.lock().unwrap().contains_key(conn_id)
    }
}

/// Called by ssh.rs when the connection closes.
pub fn drop_conn(state: &StatsState, conn_id: &str) {
    state.prev.lock().unwrap().remove(conn_id);
    state.foreign.lock().unwrap().remove(conn_id);
}

async fn run_ssh_cmd(
    ssh: &SshState,
    conn_id: &str,
    cmd: &str,
    timeout: Duration,
    output_limit: usize,
) -> CmdResult<Vec<u8>> {
    let handle = ssh.handle(conn_id)?;
    // One deadline for all steps so polls do not pile up on a stuck connection.
    let deadline = tokio::time::Instant::now() + timeout;
    let timed_out = || "err.stats.timeout".to_string();
    let mut ch = tokio::time::timeout_at(deadline, handle.channel_open_session())
        .await
        .map_err(|_| timed_out())?
        .map_err(|e| crate::err!("err.ssh.channel", error = e))?;
    let run = async {
        ch.exec(true, cmd)
            .await
            .map_err(|e| crate::err!("err.stats.exec", error = e))?;
        read_output(&mut ch, output_limit).await
    };
    let out = tokio::time::timeout_at(deadline, run).await;
    // Still polled once past the deadline, so the close request is queued unless the connection is stuck.
    let _ = tokio::time::timeout_at(deadline, ch.close()).await;
    out.map_err(|_| timed_out())?
}

#[tauri::command]
pub async fn ssh_stats(
    ssh: State<'_, SshState>,
    st: State<'_, StatsState>,
    conn_id: String,
    ports: bool,
) -> CmdResult<ServerStats> {
    let out = run_ssh_cmd(&ssh, &conn_id, &stats_cmd(ports), TIMEOUT, OUTPUT_LIMIT).await;
    if st.unsupported(&conn_id, &out) {
        return Err("err.stats.unsupported".into());
    }

    let (mut stats, sample) = decode_stats(&out?)?;
    let mut prev = st.prev.lock().unwrap();
    if let Some(p) = prev.get(&conn_id) {
        apply_rates(&mut stats, p, &sample);
    }
    // If the connection closed meanwhile, the sample is not stored.
    if ssh.handle(&conn_id).is_ok() {
        prev.insert(conn_id, sample);
    }
    Ok(stats)
}

#[tauri::command]
pub async fn ssh_list_containers(
    ssh: State<'_, SshState>,
    conn_id: String,
) -> CmdResult<Vec<ContainerInfo>> {
    let out = run_ssh_cmd(
        &ssh,
        &conn_id,
        CONTAINERS_CMD,
        LIST_TIMEOUT,
        LIST_OUTPUT_LIMIT,
    )
    .await?;
    let text = String::from_utf8_lossy(&out);
    read_containers(&text)
}

#[tauri::command]
pub async fn ssh_list_services(
    ssh: State<'_, SshState>,
    conn_id: String,
) -> CmdResult<Vec<ServiceInfo>> {
    let out = run_ssh_cmd(
        &ssh,
        &conn_id,
        SERVICES_CMD,
        LIST_TIMEOUT,
        LIST_OUTPUT_LIMIT,
    )
    .await?;
    let text = String::from_utf8_lossy(&out);
    Ok(parse_services(&text))
}

fn decode_stats(out: &[u8]) -> CmdResult<(ServerStats, Sample)> {
    let text = String::from_utf8_lossy(out);
    if text.trim() == "@@unsupported" {
        return Err("err.stats.unsupported".into());
    }
    parse_stats(&text).ok_or_else(|| FAILED.into())
}

/// Only stdout is read; stderr is skipped. An answer cut off by a lost connection is an error.
async fn read_output(ch: &mut Channel<Msg>, limit: usize) -> CmdResult<Vec<u8>> {
    let mut out = Vec::new();
    while let Some(msg) = ch.wait().await {
        match msg {
            ChannelMsg::Data { data } => {
                out.extend_from_slice(&data);
                if out.len() > limit {
                    return Err(FAILED.into());
                }
            }
            ChannelMsg::Failure => return Err(FAILED.into()),
            ChannelMsg::Eof | ChannelMsg::Close => return Ok(out),
            _ => {}
        }
    }
    Err(FAILED.into())
}

fn section<'a>(out: &'a str, name: &str) -> impl Iterator<Item = &'a str> {
    let marker = format!("@@{name}");
    out.lines()
        .map(str::trim_end)
        .skip_while(move |l| *l != marker)
        .skip(1)
        .take_while(|l| !l.starts_with("@@"))
}

fn first_field<T: std::str::FromStr>(out: &str, name: &str) -> Option<T> {
    section(out, name)
        .next()?
        .split_whitespace()
        .next()?
        .parse()
        .ok()
}

fn cpu_counters(line: &str) -> Option<(u64, u64)> {
    let mut cpu = line.split_whitespace();
    if cpu.next()? != "cpu" {
        return None;
    }
    let v: Vec<u64> = cpu.map(str::parse).collect::<Result<_, _>>().ok()?;
    if v.len() < 4 {
        return None;
    }
    // user..steal are summed (guest is already in user); idle = idle + iowait.
    let cpu_total = v.iter().take(8).try_fold(0u64, |a, b| a.checked_add(*b))?;
    let cpu_idle = v[3].checked_add(v.get(4).copied().unwrap_or(0))?;

    Some((cpu_total, cpu_idle))
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalTermStats {
    pub term_id: String,
    /// CPU time of its processes, ended ones included
    pub cpu_ticks: u64,
    /// Memory of its processes without what they share: libraries would count once per process
    pub rss: u64,
    pub processes: u32,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalStats {
    pub total_ticks: u64,
    pub terminals: Vec<LocalTermStats>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
struct LocalUsage {
    cpu_ticks: u64,
    rss: u64,
    processes: u32,
}

fn build_local_stats(
    total_ticks: u64,
    targets: &[crate::term::LocalTarget],
    usages: HashMap<String, LocalUsage>,
) -> LocalStats {
    LocalStats {
        total_ticks,
        terminals: targets
            .iter()
            .filter_map(|target| {
                let usage = usages.get(&target.term_id)?;
                Some(LocalTermStats {
                    term_id: target.term_id.clone(),
                    cpu_ticks: usage.cpu_ticks,
                    rss: usage.rss,
                    processes: usage.processes,
                })
            })
            .collect(),
    }
}

#[cfg(target_os = "linux")]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct ProcInfo {
    ppid: u32,
    sid: u32,
    cpu_ticks: u64,
}

/// Fields after the process name (which may contain spaces and parentheses), starting at field 3 (state).
#[cfg(target_os = "linux")]
fn parse_proc_stat(stat: &str) -> Option<ProcInfo> {
    let tokens: Vec<&str> = stat.rsplit_once(')')?.1.split_ascii_whitespace().collect();
    let ppid = tokens.get(1)?.parse().ok()?;
    let sid = tokens.get(3)?.parse().ok()?;
    // utime, stime, cutime, cstime: a reaped child's CPU stays visible in its parent between samples.
    let mut cpu_ticks = 0u64;
    for i in 11..=14 {
        cpu_ticks = cpu_ticks.saturating_add(tokens.get(i)?.parse::<u64>().ok()?);
    }
    Some(ProcInfo {
        ppid,
        sid,
        cpu_ticks,
    })
}

#[cfg(target_os = "linux")]
fn parse_statm_pages(statm: &str) -> Option<u64> {
    let mut fields = statm.split_ascii_whitespace().skip(1);
    let resident: u64 = fields.next()?.parse().ok()?;
    let shared: u64 = fields.next()?.parse().ok()?;
    Some(resident.saturating_sub(shared))
}

#[cfg(target_os = "linux")]
fn proc_children(procs: &HashMap<u32, ProcInfo>) -> HashMap<u32, Vec<u32>> {
    let mut children: HashMap<u32, Vec<u32>> = HashMap::new();
    for (&pid, info) in procs {
        if info.ppid != 0 && info.ppid != pid {
            children.entry(info.ppid).or_default().push(pid);
        }
    }
    children
}

/// Processes of one terminal: its descendants and anything left in its session (portable-pty makes the shell a session leader).
#[cfg(target_os = "linux")]
fn linux_tree(
    root: u32,
    procs: &HashMap<u32, ProcInfo>,
    children: &HashMap<u32, Vec<u32>>,
) -> std::collections::HashSet<u32> {
    let mut members = std::collections::HashSet::new();
    let mut stack = vec![root];
    while let Some(pid) = stack.pop() {
        if !members.insert(pid) {
            continue;
        }
        if let Some(kids) = children.get(&pid) {
            stack.extend(kids.iter().copied());
        }
    }
    for (&pid, info) in procs {
        if info.sid == root {
            members.insert(pid);
        }
    }
    members
}

#[cfg(target_os = "linux")]
fn local_sample(targets: &[crate::term::LocalTarget]) -> Option<LocalStats> {
    use std::fs::{File, read_dir, read_to_string};
    use std::io::{BufRead, BufReader};
    let mut line = String::new();
    BufReader::new(File::open("/proc/stat").ok()?)
        .read_line(&mut line)
        .ok()?;
    let (total_ticks, _) = cpu_counters(&line)?;
    let page_size = u64::try_from(unsafe { libc::sysconf(libc::_SC_PAGESIZE) })
        .ok()
        .filter(|p| *p > 0)
        .unwrap_or(4096);
    let mut procs: HashMap<u32, ProcInfo> = HashMap::new();
    for entry in read_dir("/proc").ok()?.flatten() {
        let Some(pid) = entry
            .file_name()
            .to_str()
            .and_then(|name| name.parse::<u32>().ok())
        else {
            continue;
        };
        let Ok(stat) = read_to_string(entry.path().join("stat")) else {
            continue;
        };
        if let Some(info) = parse_proc_stat(&stat) {
            procs.insert(pid, info);
        }
    }
    let children = proc_children(&procs);
    let mut usages = HashMap::new();
    for target in targets {
        if !procs.contains_key(&target.pid) {
            continue;
        }
        let mut usage = LocalUsage::default();
        for pid in linux_tree(target.pid, &procs, &children) {
            let Some(info) = procs.get(&pid) else {
                continue;
            };
            let Ok(statm) = read_to_string(format!("/proc/{pid}/statm")) else {
                continue;
            };
            let Some(pages) = parse_statm_pages(&statm) else {
                continue;
            };
            usage.cpu_ticks = usage.cpu_ticks.saturating_add(info.cpu_ticks);
            usage.rss = usage.rss.saturating_add(pages.saturating_mul(page_size));
            usage.processes = usage.processes.saturating_add(1);
        }
        if usage.processes > 0 {
            usages.insert(target.term_id.clone(), usage);
        }
    }
    Some(build_local_stats(total_ticks, targets, usages))
}

#[cfg(target_os = "macos")]
fn local_sample(targets: &[crate::term::LocalTarget]) -> Option<LocalStats> {
    use std::collections::{HashMap, HashSet};
    use std::mem::MaybeUninit;
    unsafe extern "C" {
        fn mach_absolute_time() -> u64;
    }
    // rusage_info times and mach_absolute_time use the same time unit.
    let cores = u64::try_from(unsafe { libc::sysconf(libc::_SC_NPROCESSORS_ONLN) }).ok()?;
    if cores == 0 {
        return None;
    }
    let total_ticks = unsafe { mach_absolute_time() }.saturating_mul(cores);
    let needed = unsafe { libc::proc_listallpids(std::ptr::null_mut(), 0) };
    if needed <= 0 {
        return None;
    }
    let capacity = (needed as usize).saturating_add(64);
    let mut pids = vec![0i32; capacity];
    let got = unsafe {
        libc::proc_listallpids(
            pids.as_mut_ptr().cast(),
            (pids.len() * size_of::<i32>()) as i32,
        )
    };
    if got <= 0 {
        return None;
    }
    let count = (got as usize).min(pids.len());
    let mut parents: HashMap<u32, u32> = HashMap::new();
    let mut children: HashMap<u32, Vec<u32>> = HashMap::new();
    for &pid in &pids[..count] {
        if pid <= 0 {
            continue;
        }
        let mut bsd = MaybeUninit::<libc::proc_bsdinfo>::uninit();
        let size = size_of::<libc::proc_bsdinfo>() as i32;
        let bytes = unsafe {
            libc::proc_pidinfo(
                pid,
                libc::PROC_PIDTBSDINFO,
                0,
                bsd.as_mut_ptr().cast(),
                size,
            )
        };
        if bytes != size {
            continue;
        }
        let info = unsafe { bsd.assume_init() };
        let pid = info.pbi_pid;
        parents.insert(pid, info.pbi_ppid);
        if info.pbi_ppid != 0 && info.pbi_ppid != pid {
            children.entry(info.pbi_ppid).or_default().push(pid);
        }
    }
    let mut usages = HashMap::new();
    for target in targets {
        if !parents.contains_key(&target.pid) {
            continue;
        }
        let mut seen = HashSet::new();
        let mut stack = vec![target.pid];
        let mut usage = LocalUsage::default();
        while let Some(pid) = stack.pop() {
            if !seen.insert(pid) {
                continue;
            }
            if let Some(kids) = children.get(&pid) {
                stack.extend(kids.iter().copied());
            }
            let mut info = MaybeUninit::<libc::rusage_info_v2>::uninit();
            let read = unsafe {
                libc::proc_pid_rusage(pid as i32, libc::RUSAGE_INFO_V2, info.as_mut_ptr().cast())
            };
            if read != 0 {
                continue;
            }
            let info = unsafe { info.assume_init() };
            // A child that ended and was waited for lives on in its parent's child times
            for time in [
                info.ri_user_time,
                info.ri_system_time,
                info.ri_child_user_time,
                info.ri_child_system_time,
            ] {
                usage.cpu_ticks = usage.cpu_ticks.saturating_add(time);
            }
            usage.rss = usage.rss.saturating_add(info.ri_phys_footprint);
            usage.processes = usage.processes.saturating_add(1);
        }
        if usage.processes > 0 {
            usages.insert(target.term_id.clone(), usage);
        }
    }
    Some(build_local_stats(total_ticks, targets, usages))
}

/// Fixed read-only script for WSL distros: aggregates Linux processes whose environment carries the terminal id
/// (passed through WSLENV at spawn, inherited by children). Prints one header and one row per terminal.
#[cfg(any(windows, all(test, target_os = "linux")))]
const WSL_STATS_SCRIPT: &str = r##"
hz=$(getconf CLK_TCK 2>/dev/null || echo 100)
page=$(getconf PAGESIZE 2>/dev/null || echo 4096)
echo "R $hz $page"
declare -A ticks rss count
shopt -s nullglob
# One grep finds the tagged processes: reading every environment in bash took a second. BusyBox grep has no -z and
# ends lines at NUL as it is.
z=z delim=
grep -qz x <<< x 2>/dev/null || { z= delim=$'\n'; }
while IFS= read -r -d "$delim" item; do
  [[ "$item" == /proc/*/environ:XAXA_TERM_ID=?* ]] || continue
  d="${item%%/environ:*}"
  tid="${item#*:XAXA_TERM_ID=}"
  st=""
  IFS= read -r st < "$d/stat" || continue
  rest="${st##*) }"
  read -r -a fields <<< "$rest"
  (( ${#fields[@]} >= 15 )) || continue
  ct=$(( fields[11] + fields[12] + fields[13] + fields[14] ))
  mem=""
  IFS= read -r mem < "$d/statm" || continue
  read -r _ pages shared _ <<< "$mem"
  pages=$(( pages > shared ? pages - shared : 0 ))
  ticks["$tid"]=$(( ${ticks["$tid"]:-0} + ct ))
  rss["$tid"]=$(( ${rss["$tid"]:-0} + pages ))
  count["$tid"]=$(( ${count["$tid"]:-0} + 1 ))
done < <(grep -"$z"Hs '^XAXA_TERM_ID=' /proc/[0-9]*/environ 2>/dev/null)
for tid in "${!ticks[@]}"; do
  printf 'T %s %s %s %s\n' "$tid" "${ticks[$tid]}" "${rss[$tid]}" "${count[$tid]}"
done
"##;

#[cfg(any(windows, test))]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
struct WslUsage {
    ticks: u64,
    pages: u64,
    processes: u32,
}

#[cfg(any(windows, test))]
struct WslProbe {
    hz: u64,
    page: u64,
    terms: HashMap<String, WslUsage>,
}

#[cfg(any(windows, test))]
fn parse_wsl_stats(out: &str) -> Option<WslProbe> {
    let mut hz = None;
    let mut page = None;
    let mut terms: HashMap<String, WslUsage> = HashMap::new();
    for line in out.lines() {
        let mut parts = line.split_ascii_whitespace();
        match parts.next() {
            Some("R") => {
                let h = parts.next()?.parse::<u64>().ok()?;
                let p = parts.next()?.parse::<u64>().ok()?;
                if h == 0 || p == 0 || h > 10_000_000 || p > (1 << 30) {
                    return None;
                }
                hz = Some(h);
                page = Some(p);
            }
            Some("T") => {
                let term_id = parts.next()?.to_owned();
                let ticks = parts.next()?.parse::<u64>().ok()?;
                let pages = parts.next()?.parse::<u64>().ok()?;
                let processes = parts.next()?.parse::<u32>().ok()?;
                if term_id.is_empty() {
                    continue;
                }
                let entry = terms.entry(term_id).or_default();
                entry.ticks = entry.ticks.saturating_add(ticks);
                entry.pages = entry.pages.saturating_add(pages);
                entry.processes = entry.processes.saturating_add(processes);
            }
            _ => {}
        }
    }
    Some(WslProbe {
        hz: hz?,
        page: page?,
        terms,
    })
}

#[cfg(windows)]
fn run_wsl_probe(exe: &str, distro: &str) -> Option<String> {
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Stdio};
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let mut cmd = Command::new(exe);
    if !distro.is_empty() {
        cmd.args(["-d", distro]);
    }
    cmd.args(["--exec", "/usr/bin/env", "bash", "-c", WSL_STATS_SCRIPT]);
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW);
    let mut child = cmd.spawn().ok()?;
    let deadline = std::time::Instant::now() + Duration::from_millis(1500);
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if std::time::Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(10));
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
    let out = child.wait_with_output().ok()?;
    if out.stdout.len() > 64 * 1024 {
        return None;
    }
    String::from_utf8(out.stdout).ok()
}

/// Adds the Linux part of a distro's terminals. None (the probe failed): they are left out of this sample, else the
/// next one would count all their Linux CPU time as work of a few seconds.
#[cfg(any(windows, test))]
fn add_wsl(
    usages: &mut HashMap<String, LocalUsage>,
    ids: &[&str],
    linux: Option<HashMap<String, LocalUsage>>,
) {
    let Some(linux) = linux else {
        for id in ids {
            usages.remove(*id);
        }
        return;
    };
    for (term_id, part) in linux {
        let entry = usages.entry(term_id).or_default();
        entry.cpu_ticks = entry.cpu_ticks.saturating_add(part.cpu_ticks);
        entry.rss = entry.rss.saturating_add(part.rss);
        entry.processes = entry.processes.saturating_add(part.processes);
    }
}

/// Calls `add` for `root` and its descendants. `read` gives a process's creation time and its values, None when it
/// cannot be read (its children still count). Windows gives the id of an ended parent to new processes: what is
/// older than its parent is another program's child.
#[cfg(any(windows, test))]
fn walk_tree<T>(
    root: u32,
    children: &HashMap<u32, Vec<u32>>,
    read: impl Fn(u32) -> Option<(u64, T)>,
    mut add: impl FnMut(T),
) {
    let mut seen = std::collections::HashSet::new();
    let mut stack = vec![(root, 0u64)];
    while let Some((pid, parent_created)) = stack.pop() {
        if !seen.insert(pid) {
            continue;
        }
        let mut created = parent_created;
        if let Some((at, values)) = read(pid) {
            if at < parent_created {
                continue;
            }
            created = at;
            add(values);
        }
        if let Some(kids) = children.get(&pid) {
            stack.extend(kids.iter().map(|&kid| (kid, created)));
        }
    }
}

/// The job object of a terminal's shell. Its accounting keeps the CPU time of processes that ended, which Windows
/// gives nowhere else. It limits nothing, and closing it ends nothing.
#[cfg(windows)]
#[derive(Debug)]
pub struct TermJob(std::os::windows::io::OwnedHandle);

#[cfg(windows)]
impl TermJob {
    /// Puts the just started process `pid` in a new job; what it starts from here on is in it too.
    pub fn around(pid: u32) -> Option<Self> {
        use std::os::windows::io::{FromRawHandle, OwnedHandle};
        use windows::Win32::System::JobObjects::{
            AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_BREAKAWAY_OK,
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation,
            SetInformationJobObject,
        };
        use windows::Win32::System::Threading::{
            OpenProcess, PROCESS_SET_QUOTA, PROCESS_TERMINATE,
        };
        // SAFETY: the handles are owned from here on and closed once; the limits outlive the call.
        unsafe {
            let job = CreateJobObjectW(None, windows_core::PCWSTR::null()).ok()?;
            let job = Self(OwnedHandle::from_raw_handle(job.0));
            // Programs that start a child outside the job still can
            let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
            limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_BREAKAWAY_OK;
            SetInformationJobObject(
                job.handle(),
                JobObjectExtendedLimitInformation,
                (&raw const limits).cast(),
                size_of_val(&limits) as u32,
            )
            .ok()?;
            let process = windows_core::Owned::new(
                OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, false, pid).ok()?,
            );
            AssignProcessToJobObject(job.handle(), *process).ok()?;
            Some(job)
        }
    }

    fn handle(&self) -> windows::Win32::Foundation::HANDLE {
        use std::os::windows::io::AsRawHandle;
        windows::Win32::Foundation::HANDLE(self.0.as_raw_handle())
    }

    /// CPU time (100 ns) of every process that ran in the job.
    fn cpu_ticks(&self) -> Option<u64> {
        use windows::Win32::System::JobObjects::{
            JOBOBJECT_BASIC_ACCOUNTING_INFORMATION, JobObjectBasicAccountingInformation,
            QueryInformationJobObject,
        };
        let mut info = JOBOBJECT_BASIC_ACCOUNTING_INFORMATION::default();
        // SAFETY: `info` is writable for the size given.
        unsafe {
            QueryInformationJobObject(
                Some(self.handle()),
                JobObjectBasicAccountingInformation,
                (&raw mut info).cast(),
                size_of_val(&info) as u32,
                None,
            )
        }
        .ok()?;
        u64::try_from(info.TotalUserTime.checked_add(info.TotalKernelTime)?).ok()
    }

    fn contains(&self, process: windows::Win32::Foundation::HANDLE) -> bool {
        let mut inside = windows_core::BOOL::default();
        // SAFETY: both handles are open.
        unsafe {
            windows::Win32::System::JobObjects::IsProcessInJob(
                process,
                Some(self.handle()),
                &mut inside,
            )
        }
        .is_ok()
            && inside.as_bool()
    }
}

/// None: the distro did not answer.
#[cfg(windows)]
fn probe_wsl(exe: &str, distro: &str, ids: &[&str]) -> Option<HashMap<String, LocalUsage>> {
    let probe = parse_wsl_stats(&run_wsl_probe(exe, distro)?)?;
    let mut result = HashMap::new();
    for id in ids {
        let Some(raw) = probe.terms.get(*id) else {
            continue;
        };
        let ticks = (u128::from(raw.ticks) * 10_000_000 / u128::from(probe.hz))
            .min(u128::from(u64::MAX)) as u64;
        result.insert(
            (*id).to_owned(),
            LocalUsage {
                cpu_ticks: ticks,
                rss: raw.pages.saturating_mul(probe.page),
                processes: raw.processes,
            },
        );
    }
    Some(result)
}

#[cfg(windows)]
fn local_sample(targets: &[crate::term::LocalTarget]) -> Option<LocalStats> {
    use std::collections::{HashMap, HashSet};
    use windows::Win32::Foundation::FILETIME;
    use windows::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW,
        TH32CS_SNAPPROCESS,
    };
    use windows::Win32::System::ProcessStatus::{
        GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS_EX, PROCESS_MEMORY_COUNTERS_EX2,
    };
    use windows::Win32::System::Threading::{
        GetProcessTimes, GetSystemTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    };
    let ticks =
        |time: FILETIME| (u64::from(time.dwHighDateTime) << 32) | u64::from(time.dwLowDateTime);
    let mut idle = FILETIME::default();
    let mut kernel = FILETIME::default();
    let mut user = FILETIME::default();
    // Kernel time includes idle time.
    unsafe { GetSystemTimes(Some(&mut idle), Some(&mut kernel), Some(&mut user)) }.ok()?;
    let total_ticks = ticks(kernel).saturating_add(ticks(user));
    let snapshot = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) }.ok()?;
    let snapshot = unsafe { windows_core::Owned::new(snapshot) };
    let mut entry = PROCESSENTRY32W {
        dwSize: size_of::<PROCESSENTRY32W>() as u32,
        ..Default::default()
    };
    let mut present = HashSet::new();
    let mut children: HashMap<u32, Vec<u32>> = HashMap::new();
    unsafe {
        if Process32FirstW(*snapshot, &mut entry).is_ok() {
            loop {
                let pid = entry.th32ProcessID;
                let ppid = entry.th32ParentProcessID;
                if pid != 0 {
                    present.insert(pid);
                    if ppid != 0 && ppid != pid {
                        children.entry(ppid).or_default().push(pid);
                    }
                }
                if Process32NextW(*snapshot, &mut entry).is_err() {
                    break;
                }
            }
        }
    }
    /// Private memory in RAM; before Windows 10 22H2 at most what the process has of its own.
    fn private_memory(process: windows::Win32::Foundation::HANDLE) -> Option<u64> {
        let mut now = PROCESS_MEMORY_COUNTERS_EX2::default();
        let mut old = PROCESS_MEMORY_COUNTERS_EX::default();
        // SAFETY: both structures are writable for the sizes given.
        unsafe {
            if GetProcessMemoryInfo(
                process,
                (&raw mut now).cast(),
                size_of::<PROCESS_MEMORY_COUNTERS_EX2>() as u32,
            )
            .is_ok()
            {
                return Some(now.PrivateWorkingSetSize as u64);
            }
            GetProcessMemoryInfo(
                process,
                (&raw mut old).cast(),
                size_of::<PROCESS_MEMORY_COUNTERS_EX>() as u32,
            )
            .ok()?;
        }
        Some(old.WorkingSetSize.min(old.PrivateUsage) as u64)
    }
    // Creation time, then CPU time not counted by the job, and memory
    let read = |pid: u32, job: Option<&TermJob>| -> Option<(u64, (u64, u64))> {
        let mut created = FILETIME::default();
        let mut exited = FILETIME::default();
        let mut kernel = FILETIME::default();
        let mut user = FILETIME::default();
        // Owned closes the process handle exactly once, error paths included.
        let process = unsafe {
            let process = windows_core::Owned::new(
                OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?,
            );
            GetProcessTimes(*process, &mut created, &mut exited, &mut kernel, &mut user).ok()?;
            process
        };
        let cpu = if job.is_some_and(|job| job.contains(*process)) {
            0
        } else {
            ticks(kernel).saturating_add(ticks(user))
        };
        Some((ticks(created), (cpu, private_memory(*process)?)))
    };
    let mut usages: HashMap<String, LocalUsage> = HashMap::new();
    for target in targets {
        if !present.contains(&target.pid) {
            continue;
        }
        let counted = target
            .job
            .as_deref()
            .and_then(|j| Some((j, j.cpu_ticks()?)));
        let mut usage = LocalUsage {
            cpu_ticks: counted.map_or(0, |c| c.1),
            ..Default::default()
        };
        walk_tree(
            target.pid,
            &children,
            |pid| read(pid, counted.map(|c| c.0)),
            |(cpu, memory)| {
                usage.cpu_ticks = usage.cpu_ticks.saturating_add(cpu);
                usage.rss = usage.rss.saturating_add(memory);
                usage.processes = usage.processes.saturating_add(1);
            },
        );
        if usage.processes > 0 {
            usages.insert(target.term_id.clone(), usage);
        }
    }
    // WSL2 keeps the distro's Linux processes in a VM: the Windows tree above only sees wsl.exe. Ask each
    // distro once for the Linux processes tagged with the terminal ids (bounded by a short timeout).
    let mut groups: HashMap<(String, String), Vec<&str>> = HashMap::new();
    for target in targets {
        if let Some((exe, distro)) = &target.wsl {
            groups
                .entry((exe.clone(), distro.clone()))
                .or_default()
                .push(target.term_id.as_str());
        }
    }
    for ((exe, distro), ids) in groups {
        add_wsl(&mut usages, &ids, probe_wsl(&exe, &distro, &ids));
    }
    Some(build_local_stats(total_ticks, targets, usages))
}

#[cfg(not(any(target_os = "linux", windows, target_os = "macos")))]
fn local_sample(_: &[crate::term::LocalTarget]) -> Option<LocalStats> {
    None
}

#[tauri::command]
pub async fn local_stats(
    terms: State<'_, crate::term::Terminals>,
    term_ids: Vec<String>,
) -> CmdResult<Option<LocalStats>> {
    if term_ids.is_empty() || term_ids.len() > 256 {
        return Ok(None);
    }
    let targets = terms.local_targets(&term_ids);
    if targets.is_empty() {
        return Ok(None);
    }
    tokio::task::spawn_blocking(move || local_sample(&targets))
        .await
        .map_err(|e| e.to_string())
}

fn parse_stats(out: &str) -> Option<(ServerStats, Sample)> {
    let mem_kb = |key: &str| -> Option<u64> {
        section(out, "mem")
            .find_map(|l| l.strip_prefix(key))?
            .split_whitespace()
            .next()?
            .parse()
            .ok()
    };
    let mem_total = mem_kb("MemTotal:")?.checked_mul(1024)?;
    // MemAvailable is missing on kernels before 3.14: approximated as free + buffers + cache.
    let mem_avail = match mem_kb("MemAvailable:") {
        Some(kb) => kb,
        None => mem_kb("MemFree:")?
            .saturating_add(mem_kb("Buffers:").unwrap_or(0))
            .saturating_add(mem_kb("Cached:").unwrap_or(0)),
    }
    .checked_mul(1024)?;

    let (cpu_total, cpu_idle) = cpu_counters(section(out, "stat").next()?)?;

    // f64 parsing accepts "nan"/"inf"; they become null in JSON (api.ts: number).
    let finite = |x: &f64| x.is_finite();
    let uptime: f64 = first_field(out, "uptime").filter(finite)?;
    let (rx, tx) = parse_net(out);
    let stats = ServerStats {
        hostname: section(out, "host").next().unwrap_or("").trim().to_string(),
        cpu: None,
        cores: first_field(out, "cores")?,
        load1: first_field(out, "load").filter(finite)?,
        mem_total,
        mem_used: mem_total.saturating_sub(mem_avail),
        net_rx: None,
        net_tx: None,
        uptime: uptime as u64,
        users: parse_users(out),
        disks: parse_disks(out),
        ports: parse_ports(out),
    };
    Some((
        stats,
        Sample {
            cpu_total,
            cpu_idle,
            rx,
            tx,
            at: uptime,
        },
    ))
}

/// Virtual/tunnel interfaces are skipped so physical traffic is not counted twice.
const VIRTUAL_IFACES: &[&str] = &[
    "veth",
    "docker",
    "br-",
    "virbr",
    "cni",
    "flannel",
    "cali",
    "tun",
    "tap",
    "wg",
    "tailscale",
    "vnet",
    "cilium",
    "lxc",
    "lxdbr",
    "incusbr",
    "zt",
    "vxlan",
    "podman",
];

/// /proc/net/dev: "  eth0: rx_bytes … (8 fields) tx_bytes …"; total excluding lo.
fn parse_net(out: &str) -> (u64, u64) {
    section(out, "net")
        .filter_map(|l| l.split_once(':'))
        .filter(|(name, _)| {
            let name = name.trim();
            name != "lo" && !VIRTUAL_IFACES.iter().any(|p| name.starts_with(p))
        })
        .filter_map(|(_, rest)| {
            let f: Vec<u64> = rest
                .split_whitespace()
                .map(|x| x.parse().ok())
                .collect::<Option<_>>()?;
            Some((*f.first()?, *f.get(8)?))
        })
        .fold((0u64, 0u64), |(r, t), (a, b)| {
            (r.wrapping_add(a), t.wrapping_add(b))
        })
}

/// `who`: first column is the user name; session counts sorted by name.
fn parse_users(out: &str) -> Vec<UserSessions> {
    let mut m = BTreeMap::<&str, u32>::new();
    for name in section(out, "who").filter_map(|l| l.split_whitespace().next()) {
        *m.entry(name).or_default() += 1;
    }
    m.into_iter()
        .map(|(name, sessions)| UserSessions {
            name: name.to_string(),
            sessions,
        })
        .collect()
}

/// In /proc/mounts, spaces etc. are written as octal escapes like `\040`.
fn unescape_mount(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        // First digit at most 3 (\377): larger values do not fit a byte (u8 overflow) and the kernel never emits them.
        if b[i] == b'\\'
            && i + 3 < b.len()
            && (b'0'..=b'3').contains(&b[i + 1])
            && b[i + 2..i + 4].iter().all(|c| (b'0'..=b'7').contains(c))
        {
            out.push((b[i + 1] - b'0') * 64 + (b[i + 2] - b'0') * 8 + (b[i + 3] - b'0'));
            i += 4;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Real file systems: those in /proc/mounts backed by a block device (/dev/…) or zfs (excluding squashfs/snap),
/// sizes from `df -kP`. Deduplicated by mount point and source device (bind/btrfs subvolumes).
fn parse_disks(out: &str) -> Vec<Disk> {
    // A later mount on the same point hides the earlier one: the last entry wins.
    let mut src = HashMap::new();
    for l in section(out, "mounts") {
        let f: Vec<&str> = l.split_whitespace().collect();
        if let [dev, mount, fstype, ..] = f[..] {
            src.insert(unescape_mount(mount), (dev, fstype));
        }
    }

    let mut disks: Vec<Disk> = Vec::new();
    for l in section(out, "df") {
        // df -P: "Filesystem 1024-blocks Used Available Capacity Mounted on"; the source may contain spaces,
        // so the mount point is taken after "% /" and the numbers from the last four columns before it.
        let Some(i) = l.find("% /") else { continue };
        let mount = l[i + 2..].to_string();
        let f: Vec<u64> = l[..i]
            .split_whitespace()
            .rev()
            .take(4)
            .filter_map(|t| t.parse().ok())
            .collect();
        let [_, _, used, total] = f[..] else { continue };
        if total == 0 || mount.starts_with("/snap/") || disks.iter().any(|d| d.mount == mount) {
            continue;
        }
        if !matches!(src.get(&mount), Some((_, t)) if *t != "squashfs") {
            continue;
        }
        disks.push(Disk {
            mount,
            total: total.saturating_mul(1024),
            used: used.saturating_mul(1024),
        });
    }
    disks.sort_by(|a, b| (a.mount != "/", &a.mount).cmp(&(b.mount != "/", &b.mount)));
    let mut seen = Vec::new();
    disks.retain(|d| {
        let dev = src[&d.mount].0;
        let new = !seen.contains(&dev);
        seen.push(dev);
        new
    });
    disks.truncate(MAX_DISKS);
    disks
}

/// Listening TCP sockets from `ss -tlnpH` / `ss -tlnH` (deduplicated by port, sorted ascending).
fn parse_ports(out: &str) -> Vec<ListeningPort> {
    let mut by_port: BTreeMap<u16, ListeningPort> = BTreeMap::new();
    for line in section(out, "ports") {
        let mut cols = line.split_whitespace();
        let Some(state) = cols.next() else { continue };
        if state != "LISTEN" {
            continue;
        }
        // LISTEN Recv-Q Send-Q LocalAddress:Port PeerAddress:Port [users:(("proc",...))]
        let Some(local) = cols.nth(2) else { continue };
        let Some((raw_bind, raw_port)) = local.rsplit_once(':') else {
            continue;
        };
        let Ok(port) = raw_port.parse::<u16>() else {
            continue;
        };
        if port == 0 {
            continue;
        }
        let bind = raw_bind
            .trim_start_matches('[')
            .trim_end_matches(']')
            .split('%')
            .next()
            .unwrap_or(raw_bind)
            .to_string();
        let process = line
            .find("users:((\"")
            .and_then(|idx| line[idx + 9..].split('"').next())
            .filter(|name| !name.is_empty())
            .map(str::to_string);
        match by_port.get_mut(&port) {
            Some(existing) => {
                if existing.process.is_none() && process.is_some() {
                    existing.process = process;
                }
            }
            None => {
                by_port.insert(
                    port,
                    ListeningPort {
                        port,
                        bind,
                        process,
                    },
                );
            }
        }
    }
    by_port.into_values().take(MAX_PORTS).collect()
}

fn apply_rates(stats: &mut ServerStats, prev: &Sample, cur: &Sample) {
    stats.cpu = cpu_percent(
        (prev.cpu_total, prev.cpu_idle),
        (cur.cpu_total, cur.cpu_idle),
    );
    let dt = cur.at - prev.at;
    // No rate on counter overflow/reset or reboot (uptime goes backwards).
    let rate = |a: u64, b: u64| b.checked_sub(a).filter(|_| dt > 0.0).map(|d| d as f64 / dt);
    stats.net_rx = rate(prev.rx, cur.rx);
    stats.net_tx = rate(prev.tx, cur.tx);
}

fn cpu_percent(prev: (u64, u64), cur: (u64, u64)) -> Option<f64> {
    let total = cur.0.checked_sub(prev.0).filter(|t| *t > 0)?;
    let idle = cur.1.checked_sub(prev.1)?.min(total);
    Some((total - idle) as f64 * 100.0 / total as f64)
}

/// Docker or Podman installed but unusable (no access to the socket, daemon stopped) is not the same as "no containers".
fn read_containers(out: &str) -> CmdResult<Vec<ContainerInfo>> {
    match out.lines().find_map(|l| l.strip_prefix("@@error:")) {
        Some(error) => Err(crate::err!("err.stats.containers", error = error.trim())),
        None => Ok(parse_containers(out)),
    }
}

/// Parses `CONTAINERS_CMD` output (`@@runtime:docker` / `@@runtime:podman` followed by
/// tab-delimited `ID\tNames\tImage\tState\tStatus\tPorts` rows), capped at `MAX_CONTAINERS`.
pub fn parse_containers(out: &str) -> Vec<ContainerInfo> {
    let mut runtime: Option<&str> = None;
    let mut containers = Vec::new();

    for raw_line in out.lines() {
        let line = raw_line.trim_end_matches('\r');
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Some(rt) = trimmed.strip_prefix("@@runtime:") {
            let rt = rt.trim();
            runtime = matches!(rt, "docker" | "podman").then_some(rt);
            continue;
        }
        let Some(rt) = runtime else {
            continue;
        };
        if containers.len() >= MAX_CONTAINERS {
            break;
        }
        let mut cols = line.split('\t');
        let Some(id) = cols.next().map(str::trim).filter(|s| !s.is_empty()) else {
            continue;
        };
        let Some(name) = cols.next().map(str::trim).filter(|s| !s.is_empty()) else {
            continue;
        };
        let Some(image) = cols.next().map(str::trim) else {
            continue;
        };
        let Some(state) = cols.next().map(str::trim) else {
            continue;
        };
        let Some(status) = cols.next().map(str::trim) else {
            continue;
        };
        let ports = cols.next().unwrap_or("").trim();

        containers.push(ContainerInfo {
            id: id.to_string(),
            name: name.to_string(),
            image: image.to_string(),
            state: state.to_string(),
            status: status.to_string(),
            ports: ports.to_string(),
            runtime: rt.to_string(),
        });
    }

    containers
}

fn split_first_token(s: &str) -> Option<(&str, &str)> {
    let s = s.trim_start();
    if s.is_empty() {
        return None;
    }
    match s.find(char::is_whitespace) {
        Some(idx) => Some((&s[..idx], &s[idx..])),
        None => Some((s, "")),
    }
}

fn service_priority(s: &ServiceInfo) -> u8 {
    if s.active == "failed" || s.sub == "failed" {
        0
    } else if s.active == "active" && s.sub == "running" {
        1
    } else if matches!(
        s.active.as_str(),
        "active" | "activating" | "reloading" | "deactivating"
    ) {
        2
    } else {
        3
    }
}

/// Parses `systemctl list-units --type=service --all --no-pager --no-legend --plain` output
/// into `ServiceInfo`, prioritizing failed and active services and capping at `MAX_SERVICES`.
pub fn parse_services(out: &str) -> Vec<ServiceInfo> {
    let mut services = Vec::new();

    for raw_line in out.lines() {
        let line = raw_line
            .trim()
            .trim_start_matches(['●', '×', '*'])
            .trim_start();
        if line.is_empty() {
            continue;
        }
        let Some((unit, rest)) = split_first_token(line) else {
            continue;
        };
        let Some((load, rest)) = split_first_token(rest) else {
            continue;
        };
        if unit == "UNIT" && load == "LOAD" {
            continue;
        }
        let Some((active, rest)) = split_first_token(rest) else {
            continue;
        };
        let Some((sub, rest)) = split_first_token(rest) else {
            continue;
        };
        let description = rest.trim();

        services.push(ServiceInfo {
            unit: unit.to_string(),
            load: load.to_string(),
            active: active.to_string(),
            sub: sub.to_string(),
            description: description.to_string(),
        });
    }

    services.sort_by(|a, b| {
        service_priority(a)
            .cmp(&service_priority(b))
            .then_with(|| a.unit.cmp(&b.unit))
    });
    services.truncate(MAX_SERVICES);
    services
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(target_os = "linux")]
    #[test]
    fn parses_linux_proc_and_tree() {
        let info = parse_proc_stat("42 (a ) b) S 1 2 3 4 5 6 7 8 9 10 120 30 100 200").unwrap();
        assert_eq!(
            info,
            ProcInfo {
                ppid: 1,
                sid: 3,
                cpu_ticks: 450
            }
        );
        assert!(parse_proc_stat("truncated").is_none());
        assert_eq!(parse_statm_pages("100 4096 12 0 0 0 0 0"), Some(4084));
        assert!(parse_statm_pages("100").is_none());
        let procs = HashMap::from([
            (
                100,
                ProcInfo {
                    ppid: 1,
                    sid: 100,
                    cpu_ticks: 5,
                },
            ),
            (
                101,
                ProcInfo {
                    ppid: 100,
                    sid: 100,
                    cpu_ticks: 7,
                },
            ),
            (
                102,
                ProcInfo {
                    ppid: 101,
                    sid: 200,
                    cpu_ticks: 9,
                },
            ),
            (
                150,
                ProcInfo {
                    ppid: 1,
                    sid: 100,
                    cpu_ticks: 11,
                },
            ),
            (
                200,
                ProcInfo {
                    ppid: 1,
                    sid: 200,
                    cpu_ticks: 13,
                },
            ),
        ]);
        let children = proc_children(&procs);
        let members = linux_tree(100, &procs, &children);
        for pid in [100, 101, 102, 150] {
            assert!(members.contains(&pid), "{pid}");
        }
        assert!(!members.contains(&200));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn local_sample_counts_terminal_descendants() {
        use std::os::unix::process::CommandExt;
        use std::process::{Command, Stdio};
        let Ok(mut child) = Command::new("/bin/sh")
            .args(["-c", "sleep 5 & wait"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .process_group(0)
            .spawn()
        else {
            return;
        };
        let pid = child.id();
        // The shell starts `sleep` asynchronously: wait until the child process exists before sampling.
        let children_file = format!("/proc/{pid}/task/{pid}/children");
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
        loop {
            match std::fs::read_to_string(&children_file) {
                Ok(text) if !text.trim().is_empty() => break,
                Ok(_) if std::time::Instant::now() >= deadline => break,
                Ok(_) => std::thread::sleep(std::time::Duration::from_millis(20)),
                Err(_) => {
                    std::thread::sleep(std::time::Duration::from_millis(150));
                    break;
                }
            }
        }
        let target = crate::term::LocalTarget {
            term_id: "t".into(),
            pid,
            wsl: None,
            #[cfg(windows)]
            job: None,
        };
        let sample = local_sample(&[target]);
        unsafe { libc::kill(-(pid as i32), libc::SIGKILL) };
        let _ = child.wait();
        let term = sample
            .unwrap()
            .terminals
            .into_iter()
            .next()
            .expect("process tree");
        assert_eq!(term.term_id, "t");
        assert!(term.processes >= 2, "shell and sleep: {term:?}");
        assert!(term.rss > 0);
    }

    #[test]
    fn a_failed_wsl_probe_leaves_its_terminals_out() {
        let of = |cpu_ticks| LocalUsage {
            cpu_ticks,
            rss: 1,
            processes: 1,
        };
        let mut usages = HashMap::from([("a".to_owned(), of(1)), ("b".to_owned(), of(2))]);
        add_wsl(&mut usages, &["a"], None);
        assert_eq!(usages.keys().collect::<Vec<_>>(), ["b"]);
        add_wsl(
            &mut usages,
            &["b"],
            Some(HashMap::from([("b".to_owned(), of(40))])),
        );
        assert_eq!((usages["b"].cpu_ticks, usages["b"].processes), (42, 2));
    }

    #[test]
    fn a_process_older_than_its_parent_is_not_its_child() {
        // 3 was started by an ended process whose id the shell (1) got; 5 cannot be read
        let children = HashMap::from([
            (1, vec![2, 3, 5]),
            (2, vec![1]),
            (3, vec![4]),
            (5, vec![6, 7]),
        ]);
        let created = HashMap::from([
            (1u32, 100u64),
            (2, 110),
            (3, 50),
            (4, 120),
            (6, 130),
            (7, 90),
        ]);
        let mut seen = Vec::new();
        walk_tree(
            1,
            &children,
            |pid| created.get(&pid).map(|&at| (at, pid)),
            |pid| seen.push(pid),
        );
        seen.sort_unstable();
        assert_eq!(seen, [1, 2, 6]);
    }

    /// `make`, a build or a test run is many short processes: their CPU time must not vanish with them.
    #[cfg(any(target_os = "linux", windows, target_os = "macos"))]
    #[test]
    fn cpu_of_ended_children_stays_counted() {
        use std::process::{Command, Stdio};
        use std::time::{Duration, Instant};
        // The outer shell runs a busy one to its end, then waits
        #[cfg(windows)]
        let mut cmd = {
            let mut cmd = Command::new("powershell.exe");
            cmd.args([
                "-NoProfile",
                "-Command",
                "Start-Sleep 1; powershell.exe -NoProfile -Command '$e=(Get-Date).AddSeconds(2); while((Get-Date) -lt $e){}'; 'done'; Start-Sleep 60",
            ]);
            cmd
        };
        #[cfg(not(windows))]
        let mut cmd = {
            let mut cmd = Command::new("/bin/sh");
            cmd.args([
                "-c",
                "/bin/sh -c 'i=0; while [ $i -lt 1500000 ]; do i=$((i+1)); done'; echo done; sleep 60 & wait",
            ]);
            cmd
        };
        let mut child = cmd
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let target = crate::term::LocalTarget {
            term_id: "t".into(),
            pid: child.id(),
            wsl: None,
            #[cfg(windows)]
            job: TermJob::around(child.id()).map(std::sync::Arc::new),
        };
        let ticks = || {
            local_sample(std::slice::from_ref(&target))
                .and_then(|s| Some(s.terminals.first()?.cpu_ticks))
                .unwrap_or(0)
        };
        let (tx, rx) = std::sync::mpsc::channel();
        let out = child.stdout.take().unwrap();
        std::thread::spawn(move || {
            use std::io::BufRead;
            let mut line = String::new();
            let _ = std::io::BufReader::new(out).read_line(&mut line);
            let _ = tx.send(());
        });
        let mut most = 0;
        let deadline = Instant::now() + Duration::from_secs(60);
        while rx.recv_timeout(Duration::from_millis(100)).is_err() && Instant::now() < deadline {
            most = most.max(ticks());
        }
        std::thread::sleep(Duration::from_millis(200));
        let after = ticks();
        let _ = child.kill();
        let _ = child.wait();
        assert!(most > 0, "the busy child was seen");
        assert!(after >= most, "{after} after it ended, {most} before");
    }

    #[cfg(any(windows, test))]
    #[test]
    fn parses_wsl_probe_output() {
        let out = "R 100 4096\nT t1 250 128 3\nT t2 0 0 0\n";
        let probe = parse_wsl_stats(out).unwrap();
        assert_eq!((probe.hz, probe.page), (100, 4096));
        assert_eq!(
            probe.terms.get("t1"),
            Some(&WslUsage {
                ticks: 250,
                pages: 128,
                processes: 3
            })
        );
        assert_eq!(
            probe.terms.get("t2"),
            Some(&WslUsage {
                ticks: 0,
                pages: 0,
                processes: 0
            })
        );
        assert!(parse_wsl_stats("T t1 1 1 1").is_none());
    }

    /// Runs the probe while a tagged shell and its child live; `path` goes in front of PATH.
    #[cfg(target_os = "linux")]
    fn probe_tagged(tag: &str, path: Option<&std::path::Path>) -> Option<WslProbe> {
        use std::os::unix::process::CommandExt;
        use std::process::{Command, Stdio};
        let bash = ["/bin/bash", "/usr/bin/bash"]
            .into_iter()
            .find(|p| std::path::Path::new(p).is_file())?;
        let mut child = Command::new("/bin/sh")
            .args(["-c", "sleep 30 & wait"])
            .env("XAXA_TERM_ID", tag)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .process_group(0)
            .spawn()
            .ok()?;
        std::thread::sleep(Duration::from_millis(200));
        let pid = child.id();
        let mut cmd = Command::new(bash);
        cmd.args(["--noprofile", "--norc", "-c", WSL_STATS_SCRIPT]);
        if let Some(path) = path {
            let rest = std::env::var("PATH").unwrap_or_default();
            cmd.env("PATH", format!("{}:{rest}", path.display()));
        }
        let out = cmd.output();
        unsafe { libc::kill(-(pid as i32), libc::SIGKILL) };
        let _ = child.wait();
        let out = out.unwrap();
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
        parse_wsl_stats(&String::from_utf8_lossy(&out.stdout))
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn wsl_probe_script_reads_tagged_processes() {
        let tag = "00000000-0000-4000-8000-000000000033";
        let Some(probe) = probe_tagged(tag, None) else {
            return;
        };
        let usage = probe.terms.get(tag).expect("tagged process");
        assert_eq!(usage.processes, 2, "{usage:?}");
        assert!(usage.pages > 0);
        assert!(probe.hz > 0 && probe.page > 0);
    }

    /// BusyBox grep has no -z and ends lines at NUL. One grep finds the tagged processes: reading every environment
    /// in bash took a second.
    #[cfg(target_os = "linux")]
    #[test]
    fn wsl_probe_script_works_with_busybox_grep() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let grep = dir.path().join("grep");
        std::fs::write(
            &grep,
            r##"#!/bin/sh
case $1 in -*z*) echo "grep: unrecognized option: z" >&2; exit 1 ;; esac
echo x >> "$0.calls"
shift
pattern=$1
shift
for f; do tr '\0' '\n' 2>/dev/null < "$f" | sed -n "s|$pattern|$f:&|p"; done 2>/dev/null
"##,
        )
        .unwrap();
        std::fs::set_permissions(&grep, std::fs::Permissions::from_mode(0o755)).unwrap();
        let tag = "00000000-0000-4000-8000-000000000034";
        let Some(probe) = probe_tagged(tag, Some(dir.path())) else {
            return;
        };
        assert_eq!(probe.terms.get(tag).expect("tagged process").processes, 2);
        let calls = std::fs::read_to_string(dir.path().join("grep.calls")).unwrap();
        assert_eq!(calls.lines().count(), 1);
    }

    #[cfg(any(target_os = "linux", windows, target_os = "macos"))]
    #[test]
    fn local_stats_match_frontend() {
        let target = crate::term::LocalTarget {
            term_id: "t".into(),
            pid: std::process::id(),
            wsl: None,
            #[cfg(windows)]
            job: None,
        };
        let stats = local_sample(&[target]).unwrap();
        assert!(stats.total_ticks > 0);
        let term = stats.terminals.first().expect("current process");
        assert!(term.rss > 0 && term.processes >= 1);
        crate::types::api_ts::assert_matches("LocalStats", &serde_json::to_value(&stats).unwrap());
        crate::types::api_ts::assert_matches(
            "LocalTermStats",
            &serde_json::to_value(term).unwrap(),
        );
    }

    const OUT: &str = "@@host
web-01
@@load
0.52 0.58 0.59 2/1234 56789
@@uptime
350735.47 1234567.89
@@mem
MemTotal:       16314748 kB
MemAvailable:   12000000 kB
@@cores
8
@@stat
cpu  100 0 50 800 50 0 0 0 0 0
@@net
Inter-|   Receive                                                |  Transmit
 face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed
    lo: 9999 10 0 0 0 0 0 0 9999 10 0 0 0 0 0 0
  eth0: 1000 10 0 0 0 0 0 0 500 5 0 0 0 0 0 0
  ens4:2000 20 0 0 0 0 0 0 1500 15 0 0 0 0 0 0
vethab12: 777 1 0 0 0 0 0 0 777 1 0 0 0 0 0 0
docker0: 777 1 0 0 0 0 0 0 777 1 0 0 0 0 0 0
@@who
root     pts/0        2026-12-04 10:00 (192.0.2.5)
alice    pts/1        2026-12-04 11:00 (192.0.2.6)
root     pts/2        2026-12-04 12:00 (192.0.2.5)
@@mounts
/dev/sda2 / ext4 rw,relatime 0 0
/dev/sda1 /boot/efi vfat rw 0 0
/dev/sda3 /boot ext4 rw 0 0
/dev/loop0 /snap/core/1 squashfs ro 0 0
/dev/loop1 /opt/img squashfs ro 0 0
/dev/sda2 /var/lib/bind ext4 rw 0 0
/dev/sdb1 /mnt/my\\040data ext4 rw 0 0
@@df
Filesystem     1024-blocks     Used Available Capacity Mounted on
/dev/sda2         102400000 88064000  14336000      86% /
tmpfs               1609180       32   1609148       1% /run/user/1000
/dev/sda3           1000000   220000    780000      22% /boot
/dev/sda1            524288     5243    519045       1% /boot/efi
/dev/loop0            65536    65536         0     100% /snap/core/1
/dev/loop1            65536    65536         0     100% /opt/img
/dev/sda2         102400000 88064000  14336000      86% /var/lib/bind
/dev/sdb1           2000000  1000000   1000000      50% /mnt/my data
/dev/sda2         102400000 88064000  14336000      86% /
";

    fn disk(mount: &str, total: u64, used: u64) -> Disk {
        Disk {
            mount: mount.into(),
            total: total * 1024,
            used: used * 1024,
        }
    }

    #[test]
    fn parses_output() {
        let (s, sample) = parse_stats(OUT).unwrap();
        assert_eq!(
            s,
            ServerStats {
                hostname: "web-01".into(),
                cpu: None,
                cores: 8,
                load1: 0.52,
                mem_total: 16314748 * 1024,
                mem_used: (16314748 - 12000000) * 1024,
                net_rx: None,
                net_tx: None,
                uptime: 350735,
                users: vec![
                    UserSessions {
                        name: "alice".into(),
                        sessions: 1
                    },
                    UserSessions {
                        name: "root".into(),
                        sessions: 2
                    },
                ],
                disks: vec![
                    disk("/", 102400000, 88064000),
                    disk("/boot", 1000000, 220000),
                    disk("/boot/efi", 524288, 5243),
                    disk("/mnt/my data", 2000000, 1000000),
                ],
                ports: vec![],
            }
        );
        assert_eq!(
            sample,
            Sample {
                cpu_total: 1000,
                cpu_idle: 850,
                rx: 3000,
                tx: 2000,
                at: 350735.47
            }
        );
        assert_eq!(cpu_percent((1000, 850), (1200, 900)), Some(75.0));
        assert_eq!(cpu_percent((1000, 850), (1000, 850)), None);
        assert_eq!(cpu_percent((1000, 850), (10, 5)), None);
    }

    #[test]
    fn rates_from_previous_sample() {
        let (_, prev) = parse_stats(OUT).unwrap();
        let cur = Sample {
            cpu_total: 1200,
            cpu_idle: 900,
            rx: 3000 + 10_000,
            tx: 2000 + 5_000,
            at: prev.at + 5.0,
        };
        let (mut s, _) = parse_stats(OUT).unwrap();
        apply_rates(&mut s, &prev, &cur);
        assert_eq!(
            (s.cpu, s.net_rx, s.net_tx),
            (Some(75.0), Some(2000.0), Some(1000.0))
        );

        // Counter reset (interface went down) or server rebooted: no rate.
        let (mut s, _) = parse_stats(OUT).unwrap();
        apply_rates(&mut s, &prev, &Sample { rx: 10, ..cur });
        assert_eq!((s.net_rx, s.net_tx), (None, Some(1000.0)));
        apply_rates(&mut s, &prev, &Sample { at: 3.0, ..cur });
        assert_eq!((s.net_rx, s.net_tx), (None, None));
    }

    #[test]
    fn optional_sections() {
        // Without who and with empty df/mounts the lists are empty; hostname is empty if unreadable.
        let out = OUT
            .split("@@who")
            .next()
            .unwrap()
            .replace("@@host\nweb-01\n", "@@host\n");
        let (s, _) = parse_stats(&out).unwrap();
        assert!(s.hostname.is_empty() && s.users.is_empty() && s.disks.is_empty());
        assert_eq!(unescape_mount(r"/a\040b\\"), r"/a b\\");
    }

    /// The fixed command's quoting and output format are verified on local Linux.
    #[cfg(target_os = "linux")]
    #[test]
    fn real_command_output() {
        let out = std::process::Command::new("sh")
            .args(["-c", &stats_cmd(true)])
            .output()
            .unwrap();
        let (s, sample) = parse_stats(&String::from_utf8_lossy(&out.stdout)).unwrap();
        assert!(s.cores > 0 && s.mem_total > s.mem_used && !s.hostname.is_empty());
        assert!(
            s.disks.iter().any(|d| d.mount == "/" && d.total > 0),
            "{:?}",
            s.disks
        );
        assert!(sample.rx > 0 || sample.tx > 0);
        assert!(String::from_utf8_lossy(&out.stdout).contains("\n@@ports\n"));
    }

    /// Two answers in a row without the command's markers mean "cannot run it"; one of them, a timeout or a server that
    /// sent its status before do not.
    #[test]
    fn unsupported_needs_two_foreign_answers() {
        let state = StatsState::default();
        let silent = Ok(Vec::new());
        assert!(!state.unsupported("c", &silent));
        assert!(state.unsupported("c", &silent));
        assert!(!state.unsupported("d", &silent));
        assert!(!state.unsupported("d", &Err("err.stats.timeout".into())));
        assert!(!state.unsupported("d", &silent));
        assert!(!state.unsupported("d", &Ok(b"@@host\nweb".to_vec())));
        assert!(!state.unsupported("d", &silent));
        let sample = parse_stats(OUT).unwrap().1;
        state.prev.lock().unwrap().insert("d".into(), sample);
        assert!(!state.unsupported("d", &silent));
        drop_conn(&state, "d");
        assert!(state.foreign.lock().unwrap().len() == 1);
    }

    #[test]
    fn rejects_non_linux() {
        assert!(decode_stats(b"@@unsupported\n").is_err_and(|err| err == "err.stats.unsupported"));
        assert!(decode_stats(b"").is_err_and(|err| err == FAILED));
        assert!(parse_stats("").is_none());
        assert!(parse_stats("@@load\ncat: /proc/loadavg: No such file\n").is_none());
        assert!(parse_stats(&OUT.replace("@@stat\ncpu ", "@@stat\nxyz ")).is_none());
        // Windows line endings are accepted too.
        assert!(parse_stats(&OUT.replace('\n', "\r\n")).is_some_and(|(s, _)| s.disks.len() == 4));
    }

    /// Alpine/BusyBox: `df -l -x` is unsupported, only the `df -kP /` fallback; BusyBox `who` format;
    /// `grep -c` instead of `nproc` and the 4-field cpu line of old kernels.
    const BUSYBOX: &str = "@@host
alpine-01
@@load
0.00 0.01 0.05 1/63 1234
@@uptime
12.34 40.10
@@mem
MemTotal:         506144 kB
MemAvailable:     401232 kB
@@cores
2
@@stat
cpu 10 20 30 40
@@net
Inter-|   Receive                                                |  Transmit
 face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed
    lo:       0       0    0    0    0     0          0         0        0       0    0    0    0     0       0          0
  eth0:  123456     100    0    0    0     0          0         0    65432      90    0    0    0     0       0          0
@@who
root            pts/0           00:00   Dec  4 10:00:00  192.0.2.5
@@mounts
/dev/vda3 / ext4 rw,relatime 0 0
/dev/vda1 /boot ext4 rw,relatime 0 0
@@df
Filesystem           1024-blocks    Used Available Capacity Mounted on
/dev/vda3              10255636   2316588   7398376  24% /
";

    #[test]
    fn busybox_alpine() {
        let (s, sample) = parse_stats(BUSYBOX).unwrap();
        assert_eq!(
            (
                s.hostname.as_str(),
                s.cores,
                s.load1,
                s.uptime,
                s.mem_total,
                s.mem_used
            ),
            (
                "alpine-01",
                2,
                0.0,
                12,
                506144 * 1024,
                (506144 - 401232) * 1024
            )
        );
        assert_eq!(
            s.users,
            [UserSessions {
                name: "root".into(),
                sessions: 1
            }]
        );
        assert_eq!(s.disks, [disk("/", 10255636, 2316588)]);
        assert_eq!(
            sample,
            Sample {
                cpu_total: 100,
                cpu_idle: 40,
                rx: 123456,
                tx: 65432,
                at: 12.34
            }
        );
    }

    #[test]
    fn missing_or_invalid_fields() {
        // No result if a required field is missing or not a number (neither MemAvailable nor MemFree).
        for (what, from, to) in [
            ("MemAvailable", "MemAvailable:   12000000 kB\n", ""),
            ("MemTotal", "MemTotal:       16314748 kB\n", ""),
            ("cores", "@@cores\n8\n", "@@cores\n"),
            ("load", "0.52 0.58", "x 0.58"),
            ("uptime", "350735.47 1234567.89", "-"),
            ("cpu field", "cpu  100 0 50 800 50", "cpu  100 0 50 abc 50"),
            (
                "cpu short",
                "cpu  100 0 50 800 50 0 0 0 0 0",
                "cpu  100 0 50",
            ),
            (
                "cpu overflow",
                "cpu  100 0 50 800",
                "cpu  18446744073709551615 1 50 800",
            ),
            (
                "memory overflow",
                "MemTotal:       16314748 kB",
                "MemTotal: 18446744073709551615 kB",
            ),
            ("infinite load", "0.52 0.58", "inf 0.58"),
            ("NaN uptime", "350735.47 1234567.89", "NaN 1"),
        ] {
            assert!(OUT.contains(from), "{what}");
            assert!(parse_stats(&OUT.replacen(from, to, 1)).is_none(), "{what}");
        }

        // Optional sections: counters are 0 without network; broken net/df/who lines are skipped.
        let out = OUT
            .replace("  eth0: 1000 10", "  eth0: 1000 x")
            .replace("  ens4:2000 20", "  ens4:2000 2x")
            .replace(
                "/dev/sda3           1000000   220000",
                "/dev/sda3           1000000   abc",
            );
        let (s, sample) = parse_stats(&out).unwrap();
        assert_eq!((sample.rx, sample.tx), (0, 0));
        assert_eq!(
            s.disks.iter().map(|d| d.mount.as_str()).collect::<Vec<_>>(),
            ["/", "/boot/efi", "/mnt/my data"]
        );

        // Huge values do not overflow: df saturates, the total network counter wraps.
        let big = u64::MAX / 2 + 1;
        let out = OUT
            .replace(
                "102400000 88064000",
                "18446744073709551615 18446744073709551615",
            )
            .replace("  eth0: 1000", &format!("  eth0: {big}"))
            .replace("  ens4:2000", &format!("  ens4:{big}"));
        let (s, sample) = parse_stats(&out).unwrap();
        assert_eq!((s.disks[0].total, s.disks[0].used), (u64::MAX, u64::MAX));
        assert_eq!(sample.rx, 0);
        // Text before the first section header and unknown sections are ignored.
        assert_eq!(
            parse_stats(&format!("motd line\n@@unknown\nx\n{OUT}"))
                .unwrap()
                .0,
            parse_stats(OUT).unwrap().0
        );
    }

    #[test]
    fn mem_without_mem_available() {
        // Kernel < 3.14: available = MemFree + Buffers + Cached (SwapCached excluded).
        let out = OUT.replace(
            "MemAvailable:   12000000 kB\n",
            "MemFree:   1000000 kB\nBuffers:   200000 kB\nCached:   3000000 kB\nSwapCached: 999 kB\n",
        );
        let (s, _) = parse_stats(&out).unwrap();
        assert_eq!(s.mem_used, (16314748 - 4200000) * 1024);
    }

    #[test]
    fn container_overlay_root() {
        let d =
            parse_disks("@@mounts\noverlay / overlay rw 0 0\n@@df\noverlay 1000 400 600 40% /\n");
        assert_eq!(d, [disk("/", 1000, 400)]);
        // Virtual interfaces like vnet/cilium are left out of the total traffic.
        let (rx, _) = parse_net(
            "@@net\n  eth0: 10 0 0 0 0 0 0 0 5 0\n vnet3: 99 0 0 0 0 0 0 0 9 0\ncilium_host: 7 0 0 0 0 0 0 0 7 0\n",
        );
        assert_eq!(rx, 10);
    }

    #[test]
    fn zero_deltas_and_wraparound() {
        let (_, prev) = parse_stats(OUT).unwrap();
        // Same sample: zero time and CPU delta, no division (no NaN/inf).
        let (mut s, _) = parse_stats(OUT).unwrap();
        apply_rates(&mut s, &prev, &prev);
        assert_eq!((s.cpu, s.net_rx, s.net_tx), (None, None, None));

        // Even if idle time exceeds the total it never goes below 0%; fully busy is 100%.
        assert_eq!(cpu_percent((1000, 850), (1100, 1000)), Some(0.0));
        assert_eq!(cpu_percent((1000, 850), (1100, 850)), Some(100.0));
        // Idle counter went backwards (VM, counter reset): no rate.
        assert_eq!(cpu_percent((1000, 850), (1100, 800)), None);
        // Counter wrap (at the u64 limit) counts as going backwards: no rate, no overflow panic.
        assert_eq!(cpu_percent((u64::MAX, 0), (5, 0)), None);
        let wrapped = Sample {
            rx: 5,
            tx: 5,
            at: prev.at + 1.0,
            ..prev
        };
        apply_rates(
            &mut s,
            &Sample {
                rx: u64::MAX,
                tx: u64::MAX,
                ..prev
            },
            &wrapped,
        );
        assert_eq!((s.net_rx, s.net_tx), (None, None));
        // Without network traffic the speed is 0 (not None).
        apply_rates(
            &mut s,
            &prev,
            &Sample {
                at: prev.at + 2.0,
                ..prev
            },
        );
        assert_eq!((s.net_rx, s.net_tx), (Some(0.0), Some(0.0)));
    }

    #[test]
    fn disk_selection() {
        // zfs datasets are real file systems even without /dev/; a second mount of the same device is skipped.
        let mut out = String::from(
            "@@mounts\ntank/home /home zfs rw 0 0\n/dev/sda1 / ext4 rw 0 0\n/dev/sdz1 /empty ext4 rw 0 0\n",
        );
        let mut df =
            String::from("@@df\nFilesystem 1024-blocks Used Available Capacity Mounted on\n");
        for i in 0..12 {
            out += &format!("/dev/sd{i}1 /data/disk\\040{i} xfs rw 0 0\n");
            df += &format!("/dev/sd{i}1 1000 {i} {} 1% /data/disk {i}\n", 1000 - i);
        }
        df += "tank/home 5000 100 4900 2% /home\n/dev/sda1 2000 1000 1000 50% /\n";
        // Entries with size 0 and those missing from /proc/mounts (network, tmpfs) are skipped.
        df += "/dev/sdz1 0 0 0 0% /empty\n//nas/shared files 100 50 50 50% /mnt/nas\n";
        let all = parse_disks(&(out.clone() + &df));
        // "/" first, then by name ("/data/disk 0", "/data/disk 1", "/data/disk 10", ...); at most MAX_DISKS.
        let mounts: Vec<&str> = all.iter().map(|x| x.mount.as_str()).collect();
        assert_eq!(
            mounts,
            [
                "/",
                "/data/disk 0",
                "/data/disk 1",
                "/data/disk 10",
                "/data/disk 11",
                "/data/disk 2",
                "/data/disk 3",
                "/data/disk 4"
            ]
        );
        assert_eq!((all[0].total, all[2].used), (2000 * 1024, 1024));
        // zfs is picked too before truncation.
        let few = parse_disks(
            &(out + "@@df\ntank/home 5000 100 4900 2% /home\n/dev/sdz1 0 0 0 0% /empty\n"),
        );
        assert_eq!(few, [disk("/home", 5000, 100)]);
        // Space in the source name: numbers come from the last four columns.
        let d = parse_disks(
            "@@mounts\n/dev/disk\\040a / ext4 rw 0 0\n@@df\n/dev/disk a 10 4 6 40% /\n",
        );
        assert_eq!(d, [disk("/", 10, 4)]);
    }

    #[test]
    fn mount_unescape() {
        assert_eq!(unescape_mount(r"/mnt/a\040b\011c\134d"), "/mnt/a b\tc\\d");
        assert_eq!(unescape_mount(r"/mnt/\303\274"), "/mnt/ü");
        // Invalid/incomplete escapes stay as is; an octal value that does not fit a byte does not panic.
        for s in [r"\777", r"\400", r"\04", r"\0", r"\", r"\08a", r"a\"] {
            assert_eq!(unescape_mount(s), s);
        }
        assert_eq!(unescape_mount(r"\377"), "\u{fffd}");
    }

    /// Broken/truncated output must not panic: every prefix of OUT, removed lines and random bytes.
    #[test]
    fn garbage_never_panics() {
        for (i, _) in OUT.char_indices() {
            let _ = parse_stats(&OUT[..i]);
        }
        let lines: Vec<&str> = OUT.lines().collect();
        for skip in 0..lines.len() {
            let out: Vec<&str> = lines
                .iter()
                .enumerate()
                .filter(|(i, _)| *i != skip)
                .map(|(_, l)| *l)
                .collect();
            let _ = parse_stats(&out.join("\n"));
        }
        for junk in [
            "@@",
            "@@@@@@",
            "@@df\n%",
            "@@df\n% /",
            "@@df\n1 2 3 % /",
            "@@mounts\n\\\n@@df\n\\ 1 2 3 4% /\\",
            "@@net\n:\n::::\n@@who\n\n \t\n",
            "@@stat\ncpu\n",
            "@@mem\nMemTotal:\nMemAvailable:",
            "\u{0}\u{1}@@host\n\u{fffd}",
            "@@df\n 1 1 1 1% /x\n@@mounts\n/dev/x /x\n",
        ] {
            let _ = parse_stats(junk);
            let _ = parse_disks(junk);
        }
        // Deterministic pseudo-random byte sequences (xorshift).
        let mut x: u64 = 0x9e37_79b9_7f4a_7c15;
        let alphabet = b"@@ \n\\0123456789%/:-abcdefcpuMemTotalAvailable:\r\t";
        for _ in 0..500 {
            let s: String = (0..200)
                .map(|_| {
                    x ^= x << 13;
                    x ^= x >> 7;
                    x ^= x << 17;
                    alphabet[(x % alphabet.len() as u64) as usize] as char
                })
                .collect();
            let _ = parse_stats(&s);
            let _ = parse_stats(&format!("{OUT}{s}"));
        }
    }

    #[test]
    fn stats_json_contract() {
        let (mut s, prev) = parse_stats(OUT).unwrap();
        apply_rates(
            &mut s,
            &prev,
            &Sample {
                cpu_total: 1200,
                cpu_idle: 900,
                rx: 3100,
                tx: 2000,
                at: prev.at + 1.0,
            },
        );
        s.disks.truncate(1);
        s.users.truncate(1);
        let v = serde_json::to_value(&s).unwrap();
        assert_eq!(
            v,
            serde_json::json!({
                "hostname": "web-01", "cpu": 75.0, "cores": 8, "load1": 0.52,
                "memTotal": 16314748u64 * 1024, "memUsed": (16314748u64 - 12000000) * 1024,
                "netRx": 100.0, "netTx": 0.0, "uptime": 350735,
                "users": [{"name": "alice", "sessions": 1}],
                "disks": [{"mount": "/", "total": 102400000u64 * 1024, "used": 88064000u64 * 1024}],
                "ports": [],
            })
        );
        crate::types::api_ts::assert_matches("ServerStats", &v);
        // Rates are null on the first call.
        let v = serde_json::to_value(parse_stats(OUT).unwrap().0).unwrap();
        assert_eq!(
            (&v["cpu"], &v["netRx"], &v["netTx"]),
            (
                &serde_json::Value::Null,
                &serde_json::Value::Null,
                &serde_json::Value::Null
            )
        );
    }

    #[test]
    fn parses_listening_ports_from_ss() {
        let out = "\
@@ports
LISTEN 0 128 127.0.0.1:5432 0.0.0.0:* users:((\"postgres\",pid=120,fd=5))
LISTEN 0 511 [::]:80 [::]:* users:((\"nginx\",pid=42,fd=6))
LISTEN 0 511 0.0.0.0:80 0.0.0.0:*
LISTEN 0 128 [::1%lo]:6379 [::]:*
ESTAB  0 0   10.0.0.1:22 10.0.0.2:55555
";
        assert_eq!(
            parse_ports(out),
            vec![
                ListeningPort {
                    port: 80,
                    bind: "::".into(),
                    process: Some("nginx".into()),
                },
                ListeningPort {
                    port: 5432,
                    bind: "127.0.0.1".into(),
                    process: Some("postgres".into()),
                },
                ListeningPort {
                    port: 6379,
                    bind: "::1".into(),
                    process: None,
                },
            ]
        );

        // Edge cases: port 0, overflow port, duplicate where process appears on second line, cap at MAX_PORTS (12).
        let mut edge = String::from(
            "@@ports\n\
             LISTEN 0 128 0.0.0.0:0 0.0.0.0:*\n\
             LISTEN 0 128 0.0.0.0:99999 0.0.0.0:*\n\
             LISTEN 0 128 0.0.0.0:443 0.0.0.0:*\n\
             LISTEN 0 128 [::]:443 [::]:* users:((\"caddy\",pid=9,fd=3))\n",
        );
        for p in 8000..8020 {
            edge.push_str(&format!("LISTEN 0 128 127.0.0.1:{p} 0.0.0.0:*\n"));
        }
        let parsed = parse_ports(&edge);
        assert_eq!(parsed.len(), MAX_PORTS);
        assert_eq!(parsed[0].port, 443);
        assert_eq!(parsed[0].process.as_deref(), Some("caddy"));
    }

    #[test]
    #[cfg(unix)]
    fn an_unusable_docker_is_an_error_not_an_empty_list() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let run = |script: &str| {
            let docker = dir.path().join("docker");
            std::fs::write(&docker, format!("#!/bin/sh\n{script}\n")).unwrap();
            std::fs::set_permissions(&docker, PermissionsExt::from_mode(0o755)).unwrap();
            // The real podman, if installed, must not answer for the fake docker.
            let podman = dir.path().join("podman");
            std::fs::write(&podman, "#!/bin/sh\nexit 1\n").unwrap();
            std::fs::set_permissions(&podman, PermissionsExt::from_mode(0o755)).unwrap();
            let out = std::process::Command::new("sh")
                .args(["-c", CONTAINERS_CMD])
                .env("PATH", format!("{}:/usr/bin:/bin", dir.path().display()))
                .output()
                .unwrap();
            read_containers(&String::from_utf8(out.stdout).unwrap())
        };
        assert_eq!(
            run("echo 'permission denied: docker.sock' >&2; exit 1"),
            Err(crate::err!(
                "err.stats.containers",
                error = "permission denied: docker.sock"
            ))
        );
        assert_eq!(run("exit 0"), Ok(vec![]));
        let rows = run(r"printf 'a1\tweb\tnginx\trunning\tUp\t80\n'").unwrap();
        assert_eq!(rows[0].name, "web");
    }

    #[test]
    fn parses_docker_and_podman_containers() {
        let docker_out = "\
@@runtime:docker
a1b2c3d4e5f6\tnginx-proxy\tnginx:alpine\trunning\tUp 3 hours\t0.0.0.0:80->80/tcp, :::80->80/tcp
f6e5d4c3b2a1\tredis-cache\tredis:7\texited\tExited (0) 2 days ago\t
998877665544\tworker\tapp:latest\trunning\tUp 10 minutes
";
        let containers = parse_containers(docker_out);
        assert_eq!(
            containers,
            vec![
                ContainerInfo {
                    id: "a1b2c3d4e5f6".into(),
                    name: "nginx-proxy".into(),
                    image: "nginx:alpine".into(),
                    state: "running".into(),
                    status: "Up 3 hours".into(),
                    ports: "0.0.0.0:80->80/tcp, :::80->80/tcp".into(),
                    runtime: "docker".into(),
                },
                ContainerInfo {
                    id: "f6e5d4c3b2a1".into(),
                    name: "redis-cache".into(),
                    image: "redis:7".into(),
                    state: "exited".into(),
                    status: "Exited (0) 2 days ago".into(),
                    ports: "".into(),
                    runtime: "docker".into(),
                },
                ContainerInfo {
                    id: "998877665544".into(),
                    name: "worker".into(),
                    image: "app:latest".into(),
                    state: "running".into(),
                    status: "Up 10 minutes".into(),
                    ports: "".into(),
                    runtime: "docker".into(),
                },
            ]
        );

        let podman_out = "@@runtime:podman\r\n1234567890ab\tpg\tpostgres:16\trunning\tUp 5 days\t127.0.0.1:5432->5432/tcp\r\n";
        let podman = parse_containers(podman_out);
        assert_eq!(
            podman,
            vec![ContainerInfo {
                id: "1234567890ab".into(),
                name: "pg".into(),
                image: "postgres:16".into(),
                state: "running".into(),
                status: "Up 5 days".into(),
                ports: "127.0.0.1:5432->5432/tcp".into(),
                runtime: "podman".into(),
            }]
        );
    }

    #[test]
    fn containers_cap_and_missing_runtime() {
        // Missing runtime, empty output, or unknown runtime returns empty list.
        assert!(parse_containers("").is_empty());
        assert!(parse_containers("   \n\n").is_empty());
        assert!(parse_containers("@@runtime:docker\n").is_empty());
        assert!(parse_containers("a1b2c3\tweb\tnginx\trunning\tUp 1m\t80/tcp\n").is_empty());
        assert!(
            parse_containers("@@runtime:nerdctl\na1b2c3\tweb\tnginx\trunning\tUp 1m\t80/tcp\n")
                .is_empty()
        );

        // Malformed lines are skipped; long lists are capped at MAX_CONTAINERS (200).
        let mut long =
            String::from("@@runtime:docker\nmalformed-line\n\tmissing-id\timg\trunning\tUp\t\n");
        for i in 0..250 {
            long.push_str(&format!(
                "id{i:04}\tapp-{i:04}\tnginx:latest\trunning\tUp {i} minutes\t\n"
            ));
        }
        let parsed = parse_containers(&long);
        assert_eq!(parsed.len(), MAX_CONTAINERS);
        assert_eq!(parsed[0].id, "id0000");
        assert_eq!(parsed[MAX_CONTAINERS - 1].id, "id0199");
    }

    #[test]
    fn parses_systemd_services_with_bullets_and_priority() {
        let out = "\
  UNIT                          LOAD      ACTIVE   SUB     DESCRIPTION
  apt-daily.service             loaded    inactive dead    Daily apt download activities
  ssh.service                   loaded    active   running OpenBSD Secure Shell server
● backup.service                loaded    failed   failed  Nightly backup job with extra words
  network-online.service        loaded    active   exited  Wait for Network to be Configured
  nginx.service                 loaded    active   running A high performance web server and a reverse proxy server
× crasher.service               loaded    failed   failed
  not-found.service             not-found inactive dead    not-found.service
";
        let services = parse_services(out);
        assert_eq!(
            services,
            vec![
                ServiceInfo {
                    unit: "backup.service".into(),
                    load: "loaded".into(),
                    active: "failed".into(),
                    sub: "failed".into(),
                    description: "Nightly backup job with extra words".into(),
                },
                ServiceInfo {
                    unit: "crasher.service".into(),
                    load: "loaded".into(),
                    active: "failed".into(),
                    sub: "failed".into(),
                    description: "".into(),
                },
                ServiceInfo {
                    unit: "nginx.service".into(),
                    load: "loaded".into(),
                    active: "active".into(),
                    sub: "running".into(),
                    description: "A high performance web server and a reverse proxy server".into(),
                },
                ServiceInfo {
                    unit: "ssh.service".into(),
                    load: "loaded".into(),
                    active: "active".into(),
                    sub: "running".into(),
                    description: "OpenBSD Secure Shell server".into(),
                },
                ServiceInfo {
                    unit: "network-online.service".into(),
                    load: "loaded".into(),
                    active: "active".into(),
                    sub: "exited".into(),
                    description: "Wait for Network to be Configured".into(),
                },
                ServiceInfo {
                    unit: "apt-daily.service".into(),
                    load: "loaded".into(),
                    active: "inactive".into(),
                    sub: "dead".into(),
                    description: "Daily apt download activities".into(),
                },
                ServiceInfo {
                    unit: "not-found.service".into(),
                    load: "not-found".into(),
                    active: "inactive".into(),
                    sub: "dead".into(),
                    description: "not-found.service".into(),
                },
            ]
        );
    }

    #[test]
    fn services_empty_and_capped_with_priority() {
        assert!(parse_services("").is_empty());
        assert!(parse_services("   \n\t\n").is_empty());
        assert!(parse_services("short line\n").is_empty());

        // 220 inactive services alphabetically before a failed and a running service:
        // failed and running must be preserved within the 200 cap.
        let mut out = String::new();
        for i in 0..220 {
            out.push_str(&format!(
                "  aaa-{i:03}.service loaded inactive dead Inactive service {i}\n"
            ));
        }
        out.push_str("  zzz-running.service loaded active running Running service\n");
        out.push_str("● zzz-failed.service loaded failed failed Failed service\n");

        let services = parse_services(&out);
        assert_eq!(services.len(), MAX_SERVICES);
        assert_eq!(services[0].unit, "zzz-failed.service");
        assert_eq!(services[1].unit, "zzz-running.service");
        assert_eq!(services[2].unit, "aaa-000.service");
    }

    #[test]
    fn container_and_service_json_camel_case() {
        let c = serde_json::to_value(ContainerInfo {
            id: "abc".into(),
            name: "web".into(),
            image: "nginx".into(),
            state: "running".into(),
            status: "Up 1m".into(),
            ports: "80/tcp".into(),
            runtime: "docker".into(),
        })
        .unwrap();
        assert_eq!(
            c,
            serde_json::json!({
                "id": "abc",
                "name": "web",
                "image": "nginx",
                "state": "running",
                "status": "Up 1m",
                "ports": "80/tcp",
                "runtime": "docker",
            })
        );

        let s = serde_json::to_value(ServiceInfo {
            unit: "ssh.service".into(),
            load: "loaded".into(),
            active: "active".into(),
            sub: "running".into(),
            description: "OpenBSD Secure Shell server".into(),
        })
        .unwrap();
        assert_eq!(
            s,
            serde_json::json!({
                "unit": "ssh.service",
                "load": "loaded",
                "active": "active",
                "sub": "running",
                "description": "OpenBSD Secure Shell server",
            })
        );
    }
}
