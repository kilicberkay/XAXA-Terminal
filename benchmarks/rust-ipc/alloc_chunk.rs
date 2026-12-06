// sftp.rs küçük dosya görevlerinde dosya başına `vec![0u8; CHUNK]` (1 MiB) maliyeti.
// Derle: rustc -O alloc_chunk.rs -o /tmp/.../alloc_chunk ; Çalıştır: alloc_chunk
use std::hint::black_box;
use std::time::Instant;

fn run(len: usize, iters: usize, threads: usize) -> f64 {
    let t = Instant::now();
    let hs: Vec<_> = (0..threads)
        .map(|_| {
            std::thread::spawn(move || {
                for i in 0..iters / threads {
                    let mut buf = vec![0u8; len];
                    // küçük dosya: yalnız ilk ~4 KiB yazılır
                    for b in buf.iter_mut().take(4096) {
                        *b = i as u8;
                    }
                    black_box(&buf);
                }
            })
        })
        .collect();
    for h in hs {
        h.join().unwrap();
    }
    t.elapsed().as_secs_f64() * 1e6 / iters as f64
}

fn main() {
    let iters = 20_000;
    for round in 0..5 {
        let a = run(1 << 20, iters, 6);
        let b = run(64 * 1024, iters, 6);
        let c = run(8 * 1024, iters, 6);
        println!("{{\"round\":{round},\"us_per_file_1MiB\":{a:.2},\"us_per_file_64KiB\":{b:.2},\"us_per_file_8KiB\":{c:.2}}}");
    }
}
