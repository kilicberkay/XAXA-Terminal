// Dilin bölüm dosyaları tek parçada yüklenir (i18n.svelte.ts tembel içe aktarır)
export default Object.assign({}, ...Object.values(import.meta.glob<Record<string, unknown>>("./*.json", { eager: true, import: "default" })));
