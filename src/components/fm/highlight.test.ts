import { describe, expect, it } from "vitest";
import { highlight, languageOf } from "./highlight";

const strip = (html: string) =>
  html.replace(/<[^>]+>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

describe("languageOf", () => {
  it.each([
    ["/etc/app/config.json", "json"],
    ["docker-compose.yml", "yaml"],
    ["/srv/.env", "shell"],
    ["/srv/.env.production", "shell"],
    ["deploy.sh", "shell"],
    ["/etc/nginx/nginx.conf", "ini"],
    ["app.service", "ini"],
    ["README.md", null],
  ])("%s → %s", (path, lang) => expect(languageOf(path)).toBe(lang));
});

describe("highlight", () => {
  it("HTML kaçışlıdır ve metni değiştirmez", () => {
    const src = 'echo "<script>&" # <b>\nX=$HOME';
    const html = highlight(src, "shell");
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<b>");
    expect(strip(html)).toBe(src);
  });

  it("json anahtar, dizgi, sayı ve sabitleri ayırır", () => {
    const html = highlight('{"a": "b", "n": 1.5, "ok": true}', "json");
    expect(html).toContain('<span class="text-sky-700 dark:text-sky-300">"a"</span>');
    expect(html).toContain('<span class="text-emerald-700 dark:text-emerald-400">"b"</span>');
    expect(html).toMatch(/<span class="text-amber[^"]*">1\.5<\/span>/);
    expect(html).toMatch(/<span class="text-fuchsia[^"]*">true<\/span>/);
  });

  it("yorumlar ve bölümler (yaml/ini) her dilde metni korur", () => {
    for (const [src, lang] of [
      ["key: value # note\n- item: 3", "yaml"],
      ["[server]\nlisten = 80 ; x\n# c", "ini"],
    ] as const) {
      const html = highlight(src, lang);
      expect(strip(html)).toBe(src);
      expect(html).toContain("text-muted italic");
    }
  });
});
