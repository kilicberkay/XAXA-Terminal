/**
 * Arama eşlemesi için dil bağımsız katlama: aksanlar atılır, küçük harfe çevrilir, ı → i.
 * toLocaleLowerCase("tr") "LINUX"u "lınux" yaptığından "linux" araması eşleşmiyordu.
 */
export const fold = (s: string): string =>
  s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/ı/g, "i");
