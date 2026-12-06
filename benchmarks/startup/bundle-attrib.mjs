// Vite çıktısındaki her JS parçasının baytlarını kaynak dosya gruplarına atfeder (sourcemap mappings üzerinden).
// Kullanım: npx vite build --outDir <dir> --sourcemap && node bundle-attrib.mjs <dir>/assets
// shortcut: bir eşlemeden sonraki eşlemeye kadar olan baytlar o kaynağa sayılır (satır sonu dahil); kesin değil, ±%2 yeterli.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
function vlq(seg) {
  const out = [];
  let v = 0, shift = 0;
  for (const ch of seg) {
    const d = B64.indexOf(ch);
    v += (d & 31) << shift;
    if (d & 32) { shift += 5; continue; }
    out.push(v & 1 ? -(v >> 1) : v >> 1);
    v = 0; shift = 0;
  }
  return out;
}

function group(src) {
  if (src.includes("/locales/")) return "src/locales/" + src.split("/locales/")[1].split("/")[0];
  const nm = src.lastIndexOf("node_modules/");
  if (nm >= 0) {
    const p = src.slice(nm + 13).split("/");
    return p[0].startsWith("@") ? `${p[0]}/${p[1]}` : p[0];
  }
  const s = src.indexOf("/src/");
  return s >= 0 ? src.slice(s + 1) : src;
}

const dir = process.argv[2];
const result = {};
for (const f of readdirSync(dir).filter((f) => f.endsWith(".js"))) {
  const code = readFileSync(join(dir, f), "utf8");
  const map = JSON.parse(readFileSync(join(dir, f + ".map"), "utf8"));
  const lines = code.split("\n");
  const acc = {};
  let srcIdx = 0;
  map.mappings.split(";").forEach((line, li) => {
    const text = lines[li] ?? "";
    let col = 0;
    const segs = line ? line.split(",").map(vlq) : [];
    const pts = [];
    for (const s of segs) {
      col += s[0];
      if (s.length > 1) srcIdx += s[1];
      pts.push([col, s.length > 1 ? srcIdx : -1]);
    }
    for (let i = 0; i < pts.length; i++) {
      const end = i + 1 < pts.length ? pts[i + 1][0] : text.length + 1;
      const g = pts[i][1] < 0 ? "(eşlemesiz)" : group(map.sources[pts[i][1]]);
      acc[g] = (acc[g] ?? 0) + Buffer.byteLength(text.slice(pts[i][0], end));
    }
    if (!pts.length) acc["(eşlemesiz)"] = (acc["(eşlemesiz)"] ?? 0) + text.length + 1;
  });
  result[f] = { bytes: Buffer.byteLength(code), bySource: Object.fromEntries(Object.entries(acc).sort((a, b) => b[1] - a[1])) };
}
console.log(JSON.stringify(result, null, 1));
