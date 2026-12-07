# Manual FileZilla measurement procedure (SFTP)

FileZilla 3.72.1 is a GUI application; there is no reliable automation under Wayland and `fzsftp` is not shipped
as a separate package (it cannot be driven from the command line). So the FileZilla numbers were **not measured
automatically**. The steps below are for a manual measurement with the **same server, same data and same verification**
as the XAXA and OpenSSH `sftp` measurements (benchmarks/transfer/).
There is no local FTP server (vsftpd/pyftpdlib are not installed); no FTP comparison was made.

## 0. Environment (same as the XAXA/OpenSSH measurement)

```bash
X=<scratch>/xfer      # or any other empty folder (tmpfs recommended)
B=<repo>/benchmarks/transfer
$B/make-dataset.sh $X/data "1 10 100 1024"   # rand-/zero- 1M..1024M, small100, small1000, tree (+SHA256SUMS)
$B/sshd.sh start $X/sshd 22622               # 127.0.0.1:22622, only $X/sshd/client_key
mkdir -p $X/fz-dl $X/fz-up $X/fz-config
```

Delayed scenario (optional, RTT ~= 2 x 10 ms): `python3 $B/delay_proxy.py 22623 127.0.0.1:22622 10 &`
and use port 22623 in FileZilla.

## 1. Start FileZilla with a separate configuration

To avoid touching the user's own FileZilla settings, use a separate configuration folder and a separate ssh-agent:

```bash
eval "$(ssh-agent -a $X/fz-agent.sock)"; ssh-add $X/sshd/client_key
XDG_CONFIG_HOME=$X/fz-config SSH_AUTH_SOCK=$X/fz-agent.sock /usr/bin/filezilla &
```

Settings (Edit > Settings); they must stay the same in every measurement and be written in the report:
- Transfers: "Maximum simultaneous transfers" = default 2 (can also be repeated with 1 and 6; XAXA transfers 6 small
  files of a folder in parallel). Speed limit off.
- Logging: "Show timestamps in message log" on, "Log to file" on → `$X/fz-config/fz.log`.
- Action if file exists: "Overwrite" (the target folder is emptied before each repetition; see below).

Connection: server `sftp://127.0.0.1`, port 22622, user `$(id -un)`, logon type "Normal" with an empty password
(the key comes from ssh-agent). Accept the host key on the first connection. On the remote side go to the `$X/data` folder.

The cipher in use is read from the server log (XAXA and OpenSSH used `chacha20-poly1305@openssh.com`):
`grep 'kex: server->client cipher' $X/sshd/sshd.log | tail -1`

## 2. Measurement (3 repetitions per case, the median is reported)

Cases: `rand-1M.bin, rand-10M.bin, rand-100M.bin, rand-1024M.bin, zero-1024M.bin, small100, small1000, tree`.

Download (every repetition):
1. `rm -rf $X/fz-dl/*`
2. Resource/CPU snapshot (FileZilla + fzsftp processes):
   `for p in $(pgrep -f 'filezilla|fzsftp'); do awk -v p=$p '{print p, $14+$15}' /proc/$p/stat; done > $X/cpu0.txt`
3. Select the item in the remote pane and download it to the local `$X/fz-dl` folder. When the queue empties, repeat step 2 as `cpu1.txt`.
   CPU (s) = (sum of cpu1 - cpu0) / 100. Note: a new `fzsftp` process may spawn on each connection; the first snapshot
   must be taken after the connection is established.
4. Time: in `fz.log`, the timestamp difference between the first "Starting download" line in the queue and the last
   "File transfer successful" line. For a single file, FileZilla's "transferred N bytes in S seconds" line has
   one-second resolution; for 1 MB/10 MB use the timestamp difference.
5. Integrity (mandatory). `SHA256SUMS` lines are in the form `./<relative path>`, and the downloaded item lands under
   `$X/fz-dl` with the same relative path (`C` = case name, e.g. `small1000` or `rand-100M.bin`):
   ```bash
   C=small1000; cd $X/fz-dl
   sel() { awk -v c="./$C" '{p=substr($0,67)} p==c || index(p,c"/")==1' $X/data/SHA256SUMS; }
   sel | sha256sum -c --quiet && echo OK
   [ "$(find "$C" -type f | wc -l)" = "$(sel | wc -l)" ] && echo "count OK"
   ```

Upload (every repetition): `$X/data` in the local pane, `$X/fz-up` in the remote pane (run `rm -rf $X/fz-up/*` first).
Same CPU/time steps; for integrity, step 5 is applied as is with `cd $X/fz-up`.

Peak RSS: during the transfer, `grep VmHWM /proc/$(pgrep -x fzsftp | head -1)/status`, and the same for FileZilla.

## 3. Record format

Write every measurement to `benchmarks/results/04/filezilla.jsonl` with the same fields as XAXA/OpenSSH:

```json
{"tool":"filezilla-3.72.1","case":"rand-100M.bin","dir":"down","rep":0,"bytes":104857600,"files":1,
 "secs":0.0,"cpu_secs":0.0,"mib_s":0.0,"sha256_ok":true,"concurrent":2,"cipher":"..."}
```

Comparison notes:
- The XAXA measurement excludes connection setup; in the OpenSSH measurement the `secs_net` field is the value with the
  connection time subtracted. In FileZilla the time is taken from the queue start (the connection is reused in an open session).
- If there is other load on the machine, run the measurements under a lock such as `flock <scratch>/bench.lock -c 'read'`,
  interleaved between the tools (XAXA, OpenSSH, FileZilla, ...).
- At the end: `$B/sshd.sh stop $X/sshd; ssh-agent -k; rm -rf $X/fz-dl $X/fz-up $X/data/*1024M.bin`
