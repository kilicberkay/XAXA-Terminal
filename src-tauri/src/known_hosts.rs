//! Trusted host keys screen: lists and removes the known_hosts entries kept in the vault.
use serde::Serialize;

use crate::types::CmdResult;
use crate::vault::{read, update};

/// Display text for hashed (`|1|…`) names in known_hosts.
const HASHED_HOST: &str = "err.knownHosts.hashed";

#[derive(Serialize, Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "camelCase")]
pub struct KnownHost {
    /// as written in known_hosts (`host`, `[host]:port`) or HASHED_HOST
    host: String,
    algorithm: String,
    /// `SHA256:…` (OpenSSH format)
    fingerprint: String,
}

/// `names algorithm base64 [comment]` → (names, algorithm, SHA256 fingerprint).
/// Comment, empty, @-marked (@cert-authority/@revoked: the app neither writes nor uses them) and lines whose key
/// cannot be decoded are None: hidden from the list and kept as is on removal.
fn parse_known_host_line(line: &str) -> Option<(&str, &str, String)> {
    let line = line.trim_start();
    if line.starts_with('#') || line.starts_with('@') {
        return None;
    }
    let mut f = line.split_whitespace();
    let (names, algo, b64) = (f.next()?, f.next()?, f.next()?);
    let key = russh::keys::PublicKey::from_openssh(&format!("{algo} {b64}")).ok()?;
    Some((
        names,
        algo,
        key.fingerprint(russh::keys::HashAlg::Sha256).to_string(),
    ))
}

fn shown_host(name: &str) -> &str {
    if name.starts_with('|') {
        HASHED_HOST
    } else {
        name
    }
}

/// One entry per name + key; identical-looking entries are merged (removal deletes them all).
pub(crate) fn list_known_hosts(text: &str) -> Vec<KnownHost> {
    let mut out: Vec<KnownHost> = text
        .lines()
        .filter_map(parse_known_host_line)
        .flat_map(|(names, algo, fingerprint)| {
            names
                .split(',')
                .filter(|n| !n.is_empty())
                .map(move |n| KnownHost {
                    host: shown_host(n).into(),
                    algorithm: algo.into(),
                    fingerprint: fingerprint.clone(),
                })
        })
        .collect();
    // Hashed names first (so the key text does not decide the order)
    out.sort_by(|a, b| {
        (a.host != HASHED_HOST)
            .cmp(&(b.host != HASHED_HOST))
            .then_with(|| a.cmp(b))
    });
    out.dedup();
    out
}

/// Removes this name + fingerprint match: on a multi-name line only the name is removed; the line goes with its last name.
pub(crate) fn remove_known_host(text: &str, host: &str, fingerprint: &str) -> CmdResult<String> {
    let mut out = String::with_capacity(text.len());
    let mut removed = false;
    for line in text.lines() {
        if let Some((names, _, fp)) = parse_known_host_line(line) {
            let all: Vec<&str> = names.split(',').collect();
            let kept: Vec<&str> = all
                .iter()
                .copied()
                .filter(|n| !n.is_empty() && shown_host(n) != host)
                .collect();
            let matched = all.iter().any(|n| !n.is_empty() && shown_host(n) == host);
            if fp == fingerprint && matched {
                removed = true;
                if !kept.is_empty() {
                    // the name field is the first field of the line after leading whitespace; the rest (key, comment) is kept as is
                    out.push_str(&kept.join(","));
                    out.push_str(&line.trim_start()[names.len()..]);
                    out.push('\n');
                }
                continue;
            }
        }
        out.push_str(line);
        out.push('\n');
    }
    if removed {
        Ok(out)
    } else {
        Err("err.vault.hostKeyNotFound".into())
    }
}

/// Trusted host keys in the vault (sorted by host). While locked, Err("err.vault.locked").
#[tauri::command(async)]
pub fn known_hosts_list() -> CmdResult<Vec<KnownHost>> {
    read(|d| Ok(list_known_hosts(&d.known_hosts)))
}

/// host: the listed form (`host`, `[host]:port` or hashed name); only this name + fingerprint is removed.
#[tauri::command(async)]
pub fn known_hosts_remove(host: String, fingerprint: String) -> CmdResult<()> {
    update(|d| {
        d.known_hosts = remove_known_host(&d.known_hosts, &host, &fingerprint)?;
        Ok(())
    })
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    pub(crate) const ED: &str =
        "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIJdD7y3aLq454yWBdwLWbieU1ebz9/cu7/QEXn9OIeZJ";

    pub(crate) fn fp() -> String {
        parse_known_host_line(&format!("h {ED}")).unwrap().2
    }

    pub(crate) fn kh(host: &str) -> KnownHost {
        KnownHost {
            host: host.into(),
            algorithm: "ssh-ed25519".into(),
            fingerprint: fp(),
        }
    }

    #[test]
    fn random_inputs_known_hosts() {
        for bytes in crate::tests::random_inputs(format!("a,b {ED}\n|1|salt|hash {ED}").as_bytes())
        {
            let text = String::from_utf8_lossy(&bytes);
            let hosts = list_known_hosts(&text);
            let names: usize = text.lines().map(|line| line.split(',').count()).sum();
            assert!(hosts.len() <= names);
            for h in hosts {
                let kept = remove_known_host(&text, &h.host, &h.fingerprint).unwrap();
                assert!(kept.len() <= text.len() + 1);
                assert!(!list_known_hosts(&kept).contains(&h));
            }
        }
    }

    #[test]
    fn parse_list() {
        assert!(fp().starts_with("SHA256:"));
        let text = format!(
            "# comment\n\n@cert-authority *.x {ED}\nzeta,[alpha]:2222 {ED} comment\n|1|c2FsdA==|aGFzaA== {ED}\nbroken ssh-ed25519 ???\nzeta {ED}\n"
        );
        assert_eq!(
            list_known_hosts(&text),
            vec![kh(HASHED_HOST), kh("[alpha]:2222"), kh("zeta")]
        );
        assert!(list_known_hosts("").is_empty());
    }

    #[test]
    fn remove_name_line_and_no_match() {
        let text = format!("# comment\na,b {ED} comment\n|1|eA==|eQ== {ED}\n");
        let fp = fp();
        let once = remove_known_host(&text, "a", &fp).unwrap();
        assert_eq!(
            once,
            format!("# comment\nb {ED} comment\n|1|eA==|eQ== {ED}\n")
        );
        let twice = remove_known_host(&once, "b", &fp).unwrap();
        assert_eq!(twice, format!("# comment\n|1|eA==|eQ== {ED}\n"));
        assert_eq!(
            remove_known_host(&twice, HASHED_HOST, &fp).unwrap(),
            "# comment\n"
        );
        assert!(remove_known_host(&text, "a", "SHA256:other").is_err());
        assert!(remove_known_host(&text, "c", &fp).is_err());
        assert!(remove_known_host(&text, "# comment", &fp).is_err());
    }
}
