//! Sunucu durumu: bağlantı üzerinde exec kanalıyla sabit bir komut çalıştırıp /proc çıktısını ayrıştırır.
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Duration;

use russh::{Channel, ChannelMsg, client::Msg};
use serde::Serialize;
use tauri::State;

use crate::ssh::SshState;
use crate::types::CmdResult;

const TIMEOUT: Duration = Duration::from_secs(5);
const OUTPUT_LIMIT: usize = 64 * 1024;
const FAILED: &str = "Sunucu bilgisi okunamadı";

/// Sabit komut (kullanıcı girdisi içermez). Kullanıcının giriş kabuğu fish/csh olabileceği için
/// her şey `sh -c` içinde çalışır; bölümler `@@ad` satırlarıyla ayrılır.
const STATS_CMD: &str = "env LC_ALL=C sh -c 'echo @@load; cat /proc/loadavg; echo @@uptime; cat /proc/uptime; \
echo @@mem; grep -E \"^(MemTotal|MemAvailable):\" /proc/meminfo; echo @@df; df -kP /; \
echo @@cores; nproc 2>/dev/null || grep -c ^processor /proc/cpuinfo; echo @@stat; head -n 1 /proc/stat'";

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ServerStats {
    pub cpu: Option<f64>,
    pub cores: u32,
    pub load1: f64,
    pub mem_total: u64,
    pub mem_used: u64,
    pub disk_total: u64,
    pub disk_used: u64,
    pub uptime: u64,
}

/// /proc/stat örneği: (toplam, boşta) jiffy.
type CpuSample = (u64, u64);

#[derive(Default)]
pub struct StatsState {
    prev: Mutex<HashMap<String, CpuSample>>,
}

/// ssh.rs bağlantı kapandığında çağırır.
pub fn drop_conn(state: &StatsState, conn_id: &str) {
    state.prev.lock().unwrap().remove(conn_id);
}

#[tauri::command]
pub async fn ssh_stats(ssh: State<'_, SshState>, st: State<'_, StatsState>, conn_id: String) -> CmdResult<ServerStats> {
    let handle = ssh.handle(&conn_id)?;
    let mut ch = handle
        .channel_open_session()
        .await
        .map_err(|e| format!("Oturum kanalı açılamadı: {e}"))?;
    ch.exec(true, STATS_CMD)
        .await
        .map_err(|e| format!("Komut çalıştırılamadı: {e}"))?;
    let out = tokio::time::timeout(TIMEOUT, read_output(&mut ch)).await;
    let _ = ch.close().await;
    let out = out.map_err(|_| "Sunucu bilgisi zaman aşımına uğradı".to_string())??;

    let (mut stats, sample) = parse_stats(&String::from_utf8_lossy(&out)).ok_or(FAILED)?;
    let mut prev = st.prev.lock().unwrap();
    stats.cpu = prev.get(&conn_id).and_then(|p| cpu_percent(*p, sample));
    // Bağlantı bu arada kapandıysa örnek saklanmaz.
    if ssh.handle(&conn_id).is_ok() {
        prev.insert(conn_id, sample);
    }
    Ok(stats)
}

/// Yalnızca stdout okunur; stderr atlanır.
async fn read_output(ch: &mut Channel<Msg>) -> CmdResult<Vec<u8>> {
    let mut out = Vec::new();
    while let Some(msg) = ch.wait().await {
        match msg {
            ChannelMsg::Data { data } => {
                out.extend_from_slice(&data);
                if out.len() > OUTPUT_LIMIT {
                    return Err(FAILED.into());
                }
            }
            ChannelMsg::Failure => return Err(FAILED.into()),
            ChannelMsg::Eof | ChannelMsg::Close => break,
            _ => {}
        }
    }
    Ok(out)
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
    section(out, name).next()?.split_whitespace().next()?.parse().ok()
}

fn parse_stats(out: &str) -> Option<(ServerStats, CpuSample)> {
    let mem_kb = |key: &str| -> Option<u64> {
        section(out, "mem")
            .find_map(|l| l.strip_prefix(key))?
            .split_whitespace()
            .next()?
            .parse()
            .ok()
    };
    let mem_total = mem_kb("MemTotal:")?.checked_mul(1024)?;
    let mem_avail = mem_kb("MemAvailable:")?.checked_mul(1024)?;

    // df -P: "Dosya sistemi 1024-blocks Used Available Capacity Mounted"; sondan sayılır (adda boşluk olabilir).
    let df: Vec<&str> = section(out, "df").last()?.split_whitespace().collect();
    let n = df.len();
    if n < 6 {
        return None;
    }
    let disk_total = df[n - 5].parse::<u64>().ok()?.checked_mul(1024)?;
    let disk_used = df[n - 4].parse::<u64>().ok()?.checked_mul(1024)?;

    let mut cpu = section(out, "stat").next()?.split_whitespace();
    if cpu.next()? != "cpu" {
        return None;
    }
    let v: Vec<u64> = cpu.map(str::parse).collect::<Result<_, _>>().ok()?;
    if v.len() < 4 {
        return None;
    }
    // user..steal toplanır (guest zaten user içinde); boşta = idle + iowait.
    let total = v.iter().take(8).try_fold(0u64, |a, b| a.checked_add(*b))?;
    let idle = v[3].checked_add(v.get(4).copied().unwrap_or(0))?;

    let uptime: f64 = first_field(out, "uptime")?;
    let stats = ServerStats {
        cpu: None,
        cores: first_field(out, "cores")?,
        load1: first_field(out, "load")?,
        mem_total,
        mem_used: mem_total.saturating_sub(mem_avail),
        disk_total,
        disk_used,
        uptime: uptime as u64,
    };
    Some((stats, (total, idle)))
}

fn cpu_percent(prev: CpuSample, cur: CpuSample) -> Option<f64> {
    let total = cur.0.checked_sub(prev.0).filter(|t| *t > 0)?;
    let idle = cur.1.checked_sub(prev.1)?.min(total);
    Some((total - idle) as f64 * 100.0 / total as f64)
}

#[cfg(test)]
mod tests {
    use super::*;

    const OUT: &str = "@@load
0.52 0.58 0.59 2/1234 56789
@@uptime
350735.47 1234567.89
@@mem
MemTotal:       16314748 kB
MemAvailable:   12000000 kB
@@df
Filesystem     1024-blocks     Used Available Capacity Mounted on
/dev/my disk      102400000 40960000  56320000      43% /
@@cores
8
@@stat
cpu  100 0 50 800 50 0 0 0 0 0
";

    #[test]
    fn parses_output() {
        let (s, sample) = parse_stats(OUT).unwrap();
        assert_eq!(
            s,
            ServerStats {
                cpu: None,
                cores: 8,
                load1: 0.52,
                mem_total: 16314748 * 1024,
                mem_used: (16314748 - 12000000) * 1024,
                disk_total: 102400000 * 1024,
                disk_used: 40960000 * 1024,
                uptime: 350735,
            }
        );
        assert_eq!(sample, (1000, 850));
        assert_eq!(cpu_percent((1000, 850), (1200, 900)), Some(75.0));
        assert_eq!(cpu_percent((1000, 850), (1000, 850)), None);
        assert_eq!(cpu_percent((1000, 850), (10, 5)), None);
    }

    /// Sabit komutun tırnaklaması ve çıktı biçimi yerel Linux'ta doğrulanır.
    #[cfg(target_os = "linux")]
    #[test]
    fn real_command_output() {
        let out = std::process::Command::new("sh").args(["-c", STATS_CMD]).output().unwrap();
        let (s, _) = parse_stats(&String::from_utf8_lossy(&out.stdout)).unwrap();
        assert!(s.cores > 0 && s.mem_total > s.mem_used && s.disk_total > 0);
    }

    #[test]
    fn rejects_non_linux() {
        assert!(parse_stats("").is_none());
        assert!(parse_stats("@@load\ncat: /proc/loadavg: No such file\n").is_none());
        assert!(parse_stats(&OUT.replace("@@stat\ncpu ", "@@stat\nxyz ")).is_none());
        // Windows satır sonları da kabul edilir.
        assert!(parse_stats(&OUT.replace('\n', "\r\n")).is_some());
    }
}
