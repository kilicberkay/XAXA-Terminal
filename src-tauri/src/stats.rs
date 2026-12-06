//! Sunucu durumu: bağlantı üzerinde exec kanalıyla sabit bir komut çalıştırıp /proc çıktısını ayrıştırır.
use std::collections::{BTreeMap, HashMap};
use std::sync::Mutex;
use std::time::Duration;

use russh::{Channel, ChannelMsg, client::Msg};
use serde::Serialize;
use tauri::State;

use crate::ssh::SshState;
use crate::types::CmdResult;

const TIMEOUT: Duration = Duration::from_secs(5);
/// Çok bağlama noktalı (k8s/docker) sunucularda /proc/mounts ve df uzun olabilir.
const OUTPUT_LIMIT: usize = 256 * 1024;
const FAILED: &str = "err.stats.failed";
const MAX_DISKS: usize = 8;

/// Sabit komut (kullanıcı girdisi içermez). Kullanıcının giriş kabuğu fish/csh olabileceği için
/// her şey `sh -c` içinde çalışır; bölümler `@@ad` satırlarıyla ayrılır. Kapsayıcılarda kök (`/`) overlay
/// olabilir: overlay bağlamalarından yalnızca `/` alınır.
/// ponytail: Linux /proc ile sınırlı. Sınır: diğer işletim sistemleri. Yükseltme: başka bir uzak sistem için istatistik desteği istendiğinde.
/// shortcut: `df -l -x` GNU'ya özgü (ağ bağlamalarında takılmayı önler); BusyBox vb.'de yalnızca `/` gösterilir.
const STATS_CMD: &str = "env LC_ALL=C sh -c 'if [ ! -r /proc/stat ]; then \
case \"$(uname -s 2>/dev/null)\" in Linux|\"\") ;; *) echo @@unsupported; exit 0 ;; esac; fi; \
echo @@host; cat /proc/sys/kernel/hostname; \
echo @@load; cat /proc/loadavg; echo @@uptime; cat /proc/uptime; \
echo @@mem; grep -E \"^(MemTotal|MemAvailable|MemFree|Buffers|Cached):\" /proc/meminfo; \
echo @@cores; nproc 2>/dev/null || grep -c ^processor /proc/cpuinfo; echo @@stat; head -n 1 /proc/stat; \
echo @@net; cat /proc/net/dev; echo @@who; who 2>/dev/null; \
echo @@mounts; grep -E \"^/dev/| zfs |^overlay / \" /proc/mounts; \
echo @@df; df -kPl -x tmpfs -x devtmpfs -x squashfs 2>/dev/null || df -kP / 2>/dev/null'";

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ServerStats {
    pub hostname: String,
    pub cpu: Option<f64>,
    pub cores: u32,
    pub load1: f64,
    pub mem_total: u64,
    pub mem_used: u64,
    /// bayt/sn; ilk çağrıda veya sayaç sıfırlanınca None
    pub net_rx: Option<f64>,
    pub net_tx: Option<f64>,
    pub uptime: u64,
    pub users: Vec<UserSessions>,
    pub disks: Vec<Disk>,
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

/// Oran hesabı için sayaçlar; zaman olarak uzak /proc/uptime kullanılır (ağ gecikmesinden bağımsız).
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
}

/// ssh.rs bağlantı kapandığında çağırır.
pub fn drop_conn(state: &StatsState, conn_id: &str) {
    state.prev.lock().unwrap().remove(conn_id);
}

#[tauri::command]
pub async fn ssh_stats(
    ssh: State<'_, SshState>,
    st: State<'_, StatsState>,
    conn_id: String,
) -> CmdResult<ServerStats> {
    let handle = ssh.handle(&conn_id)?;
    // Her adım zaman aşımına bağlı: takılı bağlantıda yoklamalar birikmesin.
    let timed_out = || "err.stats.timeout".to_string();
    let mut ch = tokio::time::timeout(TIMEOUT, handle.channel_open_session())
        .await
        .map_err(|_| timed_out())?
        .map_err(|e| crate::err!("err.ssh.channel", error = e))?;
    let run = async {
        ch.exec(true, STATS_CMD)
            .await
            .map_err(|e| crate::err!("err.stats.exec", error = e))?;
        read_output(&mut ch).await
    };
    let out = tokio::time::timeout(TIMEOUT, run).await;
    let _ = tokio::time::timeout(TIMEOUT, ch.close()).await;
    let out = out.map_err(|_| timed_out())??;

    let (mut stats, sample) = decode_stats(&out)?;
    let mut prev = st.prev.lock().unwrap();
    if let Some(p) = prev.get(&conn_id) {
        apply_rates(&mut stats, p, &sample);
    }
    // Bağlantı bu arada kapandıysa örnek saklanmaz.
    if ssh.handle(&conn_id).is_ok() {
        prev.insert(conn_id, sample);
    }
    Ok(stats)
}

fn decode_stats(out: &[u8]) -> CmdResult<(ServerStats, Sample)> {
    let text = String::from_utf8_lossy(out);
    if text.trim() == "@@unsupported" {
        return Err("err.stats.unsupported".into());
    }
    parse_stats(&text).ok_or_else(|| FAILED.into())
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
    section(out, name)
        .next()?
        .split_whitespace()
        .next()?
        .parse()
        .ok()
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
    // MemAvailable 3.14 öncesi çekirdeklerde yok: boş + tampon + önbellek ile yaklaşık hesaplanır.
    let mem_avail = match mem_kb("MemAvailable:") {
        Some(kb) => kb,
        None => mem_kb("MemFree:")?
            .saturating_add(mem_kb("Buffers:").unwrap_or(0))
            .saturating_add(mem_kb("Cached:").unwrap_or(0)),
    }
    .checked_mul(1024)?;

    let mut cpu = section(out, "stat").next()?.split_whitespace();
    if cpu.next()? != "cpu" {
        return None;
    }
    let v: Vec<u64> = cpu.map(str::parse).collect::<Result<_, _>>().ok()?;
    if v.len() < 4 {
        return None;
    }
    // user..steal toplanır (guest zaten user içinde); boşta = idle + iowait.
    let cpu_total = v.iter().take(8).try_fold(0u64, |a, b| a.checked_add(*b))?;
    let cpu_idle = v[3].checked_add(v.get(4).copied().unwrap_or(0))?;

    // f64 ayrıştırması "nan"/"inf" kabul eder; JSON'da null olur (api.ts: number).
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

/// Sanal/tünel arayüzleri fiziksel trafiği ikinci kez saymasın diye atlanır.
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

/// /proc/net/dev: "  eth0: rx_bytes … (8 alan) tx_bytes …"; lo hariç toplam.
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

/// `who`: ilk sütun kullanıcı adı; ada göre sıralı oturum sayıları.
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

/// /proc/mounts'ta boşluk vb. `\040` gibi sekizli kaçışla yazılır.
fn unescape_mount(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        // İlk hane en çok 3 (\377): daha büyüğü bayta sığmaz (u8 taşması), çekirdek de üretmez.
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

/// Gerçek dosya sistemleri: /proc/mounts'tan blok aygıtlı (/dev/…) veya zfs olanlar (squashfs/snap hariç),
/// boyutlar `df -kP`'den. Bağlama noktası ve kaynak aygıta göre tekilleştirilir (bind/btrfs alt birimleri).
fn parse_disks(out: &str) -> Vec<Disk> {
    // Aynı noktaya sonradan yapılan bağlama öncekini örter: son kayıt geçerli.
    let mut src = HashMap::new();
    for l in section(out, "mounts") {
        let f: Vec<&str> = l.split_whitespace().collect();
        if let [dev, mount, fstype, ..] = f[..] {
            src.insert(unescape_mount(mount), (dev, fstype));
        }
    }

    let mut disks: Vec<Disk> = Vec::new();
    for l in section(out, "df") {
        // df -P: "Kaynak 1024-blocks Used Available Capacity Bağlama"; kaynak boşluk içerebilir,
        // bu yüzden bağlama noktası "% /" sonrasından, sayılar ondan önceki son dört sütundan alınır.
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

fn apply_rates(stats: &mut ServerStats, prev: &Sample, cur: &Sample) {
    stats.cpu = cpu_percent(
        (prev.cpu_total, prev.cpu_idle),
        (cur.cpu_total, cur.cpu_idle),
    );
    let dt = cur.at - prev.at;
    // Sayaç taşması/sıfırlanması veya yeniden başlatma (uptime geriler) durumunda oran yok.
    let rate = |a: u64, b: u64| b.checked_sub(a).filter(|_| dt > 0.0).map(|d| d as f64 / dt);
    stats.net_rx = rate(prev.rx, cur.rx);
    stats.net_tx = rate(prev.tx, cur.tx);
}

fn cpu_percent(prev: (u64, u64), cur: (u64, u64)) -> Option<f64> {
    let total = cur.0.checked_sub(prev.0).filter(|t| *t > 0)?;
    let idle = cur.1.checked_sub(prev.1)?.min(total);
    Some((total - idle) as f64 * 100.0 / total as f64)
}

#[cfg(test)]
mod tests {
    use super::*;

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

        // Sayaç sıfırlandı (arayüz kalktı) veya sunucu yeniden başladı: oran yok.
        let (mut s, _) = parse_stats(OUT).unwrap();
        apply_rates(&mut s, &prev, &Sample { rx: 10, ..cur });
        assert_eq!((s.net_rx, s.net_tx), (None, Some(1000.0)));
        apply_rates(&mut s, &prev, &Sample { at: 3.0, ..cur });
        assert_eq!((s.net_rx, s.net_tx), (None, None));
    }

    #[test]
    fn optional_sections() {
        // who yoksa ve df/mounts boşsa liste boş döner; hostname okunamazsa boş.
        let out = OUT
            .split("@@who")
            .next()
            .unwrap()
            .replace("@@host\nweb-01\n", "@@host\n");
        let (s, _) = parse_stats(&out).unwrap();
        assert!(s.hostname.is_empty() && s.users.is_empty() && s.disks.is_empty());
        assert_eq!(unescape_mount(r"/a\040b\\"), r"/a b\\");
    }

    /// Sabit komutun tırnaklaması ve çıktı biçimi yerel Linux'ta doğrulanır.
    #[cfg(target_os = "linux")]
    #[test]
    fn real_command_output() {
        let out = std::process::Command::new("sh")
            .args(["-c", STATS_CMD])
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
    }

    #[test]
    fn rejects_non_linux() {
        assert!(decode_stats(b"@@unsupported\n").is_err_and(|err| err == "err.stats.unsupported"));
        assert!(decode_stats(b"").is_err_and(|err| err == FAILED));
        assert!(parse_stats("").is_none());
        assert!(parse_stats("@@load\ncat: /proc/loadavg: No such file\n").is_none());
        assert!(parse_stats(&OUT.replace("@@stat\ncpu ", "@@stat\nxyz ")).is_none());
        // Windows satır sonları da kabul edilir.
        assert!(parse_stats(&OUT.replace('\n', "\r\n")).is_some_and(|(s, _)| s.disks.len() == 4));
    }

    /// Alpine/BusyBox: `df -l -x` desteklenmez, yalnızca `df -kP /` yedeği; BusyBox `who` biçimi;
    /// `nproc` yerine `grep -c` ve eski çekirdeklerin 4 alanlı cpu satırı.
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
        // Zorunlu alanlardan biri yoksa ya da sayı değilse (MemAvailable de MemFree de yoksa) sonuç yok.
        for (what, from, to) in [
            ("MemAvailable", "MemAvailable:   12000000 kB\n", ""),
            ("MemTotal", "MemTotal:       16314748 kB\n", ""),
            ("cores", "@@cores\n8\n", "@@cores\n"),
            ("load", "0.52 0.58", "x 0.58"),
            ("uptime", "350735.47 1234567.89", "-"),
            ("cpu alanı", "cpu  100 0 50 800 50", "cpu  100 0 50 abc 50"),
            (
                "cpu kısa",
                "cpu  100 0 50 800 50 0 0 0 0 0",
                "cpu  100 0 50",
            ),
            (
                "cpu taşması",
                "cpu  100 0 50 800",
                "cpu  18446744073709551615 1 50 800",
            ),
            (
                "bellek taşması",
                "MemTotal:       16314748 kB",
                "MemTotal: 18446744073709551615 kB",
            ),
            ("sonsuz yük", "0.52 0.58", "inf 0.58"),
            ("NaN uptime", "350735.47 1234567.89", "NaN 1"),
        ] {
            assert!(OUT.contains(from), "{what}");
            assert!(parse_stats(&OUT.replacen(from, to, 1)).is_none(), "{what}");
        }

        // İsteğe bağlı bölümler: ağ yoksa sayaçlar 0, bozuk ağ/df/who satırları atlanır.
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

        // Aşırı büyük değerler taşmaz: df doyurulur, toplam ağ sayacı sarar.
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
        // Bölüm başlığından önceki ve tanınmayan bölümler yok sayılır.
        assert_eq!(
            parse_stats(&format!("motd satırı\n@@bilinmeyen\nx\n{OUT}"))
                .unwrap()
                .0,
            parse_stats(OUT).unwrap().0
        );
    }

    #[test]
    fn mem_without_mem_available() {
        // < 3.14 çekirdek: kullanılabilir = MemFree + Buffers + Cached (SwapCached karışmaz).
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
        // vnet/cilium gibi sanal arayüzler toplam trafiğe girmez.
        let (rx, _) = parse_net(
            "@@net\n  eth0: 10 0 0 0 0 0 0 0 5 0\n vnet3: 99 0 0 0 0 0 0 0 9 0\ncilium_host: 7 0 0 0 0 0 0 0 7 0\n",
        );
        assert_eq!(rx, 10);
    }

    #[test]
    fn zero_deltas_and_wraparound() {
        let (_, prev) = parse_stats(OUT).unwrap();
        // Aynı örnek: zaman ve CPU farkı sıfır, bölme yapılmaz (NaN/inf yok).
        let (mut s, _) = parse_stats(OUT).unwrap();
        apply_rates(&mut s, &prev, &prev);
        assert_eq!((s.cpu, s.net_rx, s.net_tx), (None, None, None));

        // Boşta geçen süre toplamdan fazla görünse de %0'ın altına inmez; tamamen meşgul %100.
        assert_eq!(cpu_percent((1000, 850), (1100, 1000)), Some(0.0));
        assert_eq!(cpu_percent((1000, 850), (1100, 850)), Some(100.0));
        // Boşta sayacı geriledi (sanal makine, sayaç sıfırlandı): oran yok.
        assert_eq!(cpu_percent((1000, 850), (1100, 800)), None);
        // Sayaç sarması (u64 sınırında) geriye gidiş sayılır: oran yok, taşma panic'i yok.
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
        // Ağ trafiği yoksa hız 0 (None değil).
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
        // zfs veri kümeleri /dev/ olmadan da gerçek dosya sistemidir; aynı aygıtın ikinci bağlaması atlanır.
        let mut out = String::from(
            "@@mounts\ntank/home /home zfs rw 0 0\n/dev/sda1 / ext4 rw 0 0\n/dev/sdz1 /bos ext4 rw 0 0\n",
        );
        let mut df =
            String::from("@@df\nFilesystem 1024-blocks Used Available Capacity Mounted on\n");
        for i in 0..12 {
            out += &format!("/dev/sd{i}1 /data/disk\\040{i} xfs rw 0 0\n");
            df += &format!("/dev/sd{i}1 1000 {i} {} 1% /data/disk {i}\n", 1000 - i);
        }
        df += "tank/home 5000 100 4900 2% /home\n/dev/sda1 2000 1000 1000 50% /\n";
        // Boyutu 0 olan ve /proc/mounts'ta olmayan (ağ, tmpfs) girdiler atlanır.
        df += "/dev/sdz1 0 0 0 0% /bos\n//nas/paylaşım alanı 100 50 50 50% /mnt/nas\n";
        let all = parse_disks(&(out.clone() + &df));
        // "/" önce, sonra ada göre ("/data/disk 0", "/data/disk 1", "/data/disk 10", ...); en çok MAX_DISKS.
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
        // Kesilmeden önce zfs de seçilir.
        let few = parse_disks(
            &(out + "@@df\ntank/home 5000 100 4900 2% /home\n/dev/sdz1 0 0 0 0% /bos\n"),
        );
        assert_eq!(few, [disk("/home", 5000, 100)]);
        // Kaynak adında boşluk: sayılar sondan dört sütundan alınır.
        let d = parse_disks(
            "@@mounts\n/dev/disk\\040a / ext4 rw 0 0\n@@df\n/dev/disk a 10 4 6 40% /\n",
        );
        assert_eq!(d, [disk("/", 10, 4)]);
    }

    #[test]
    fn mount_unescape() {
        assert_eq!(unescape_mount(r"/mnt/a\040b\011c\134d"), "/mnt/a b\tc\\d");
        assert_eq!(unescape_mount(r"/mnt/\303\274"), "/mnt/ü");
        // Geçersiz/eksik kaçışlar olduğu gibi kalır; bayta sığmayan sekizli sayı panic'e yol açmaz.
        for s in [r"\777", r"\400", r"\04", r"\0", r"\", r"\08a", r"a\"] {
            assert_eq!(unescape_mount(s), s);
        }
        assert_eq!(unescape_mount(r"\377"), "\u{fffd}");
    }

    /// Bozuk/kesik çıktı panic'e yol açmamalı: OUT'un her öneki, satır çıkarmaları ve rastgele baytlar.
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
        // Deterministik sahte rastgele bayt dizileri (xorshift).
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
            })
        );
        crate::types::api_ts::assert_matches("ServerStats", &v);
        // İlk çağrıda oranlar null.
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
}
