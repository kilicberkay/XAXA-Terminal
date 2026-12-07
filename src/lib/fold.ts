/**
 * Locale-independent folding for search matching: strips diacritics, lowercases, ı → i.
 * toLocaleLowerCase("tr") turned "LINUX" into "lınux", so a "linux" search did not match.
 */
export const fold = (s: string): string =>
  s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/ı/g, "i");
