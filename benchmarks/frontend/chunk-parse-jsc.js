// jsc ile her dist/assets/*.js parçasının modül sözdizimi denetim (ön ayrıştırma) süresi.
// Kullanım: jsc benchmarks/frontend/chunk-parse-jsc.js -- dist/assets/a.js dist/assets/b.js ...
const out = {};
for (const f of arguments) {
  const src = read(f);
  const ms = [];
  for (let i = 0; i < 9; i++) { const t = preciseTime(); checkModuleSyntax(src); ms.push((preciseTime() - t) * 1000); }
  ms.sort((a, b) => a - b);
  out[f] = { bytes: src.length, parse_ms_median: ms[4], min: ms[0], max: ms[8] };
}
print(JSON.stringify(out, null, 2));
