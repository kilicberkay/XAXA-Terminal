// Terminal ile dosya paneli arasındaki klasör eşitlemesi (OSC 7) için saf yardımcılar.

/** OSC 7 verisi (`file://host/yol`) → mutlak yol; file URL'si değilse null */
export function parseOsc7(data: string): string | null {
  const m = /^file:\/\/[^/]*(\/.*)$/s.exec(data);
  if (!m) return null;
  try {
    return decodeURIComponent(m[1]);
  } catch {
    return m[1]; // kodlanmamış ham yol (ör. tek başına %)
  }
}

/**
 * Kabuğa OSC 7 bildirimi ekleyen tek satır (yalnızca kullanıcı isteyince gönderilir).
 * Baştaki boşluk: HISTCONTROL=ignorespace/ignoreboth ise bash geçmişine girmez.
 * zsh: precmd kancası (add-zsh-hook zaten tekrarı engeller). bash: PROMPT_COMMAND başına eklenir;
 * dizi ise yalnızca ilk öğesi değişir, diğerleri korunur. İki kez çalıştırmak çift kayıt yapmaz.
 * Yolda %, boşluk ve kontrol karakterleri yüzde kodlanır; ASCII dışı karakterler UTF-8 olarak ham gider.
 * Kancanın çıkış kodu ($?) korunur ki istem/diğer kancalar etkilenmesin.
 */
export const OSC7_HOOK =
  " __xaxa_osc7(){ local r=$? p=$PWD o= c; while [ -n \"$p\" ]; do c=${p:0:1}; p=${p:1}; " +
  "case $c in %|' '|[[:cntrl:]]) o=$o$(printf '%%%02X' \"'$c\");; *) o=$o$c;; esac; done; " +
  "printf '\\033]7;file://%s%s\\033\\\\' \"${HOSTNAME:-$HOST}\" \"$o\"; return $r; }; " +
  "if [ -n \"$ZSH_VERSION\" ]; then autoload -Uz add-zsh-hook && add-zsh-hook precmd __xaxa_osc7; " +
  "elif [ -n \"$BASH_VERSION\" ]; then case \";${PROMPT_COMMAND[*]-};\" in *__xaxa_osc7*) ;; " +
  "*) PROMPT_COMMAND=\"__xaxa_osc7${PROMPT_COMMAND:+;$PROMPT_COMMAND}\";; esac; fi\r";

/** Kontrol karakteri, ters eğik çizgi (fish) veya ünlem (csh/tcsh) içeren yol terminale yazılırsa güvensiz yorumlanabilir */
export const unsafeForTerminal = (path: string): boolean => /[\x00-\x1f\x7f\\!]/.test(path);

/** ` cd -- '<yol>'` + Enter; tek tırnak `'\''` ile kaçırılır, baştaki boşluk geçmişe girmesin diye */
export const cdLine = (path: string): string => ` cd -- '${path.replaceAll("'", "'\\''")}'\r`;
