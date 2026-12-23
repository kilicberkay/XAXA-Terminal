// Runs before the first paint: the window opens in the theme of the settings (settings.svelte.ts takes over later).
// A file of its own because the CSP allows no inline script.
(() => {
  let theme;
  try {
    theme = JSON.parse(localStorage.getItem("xaxa.settings"))?.theme;
  } catch {
    // Unreadable settings or blocked storage: the system preference
  }
  const dark = theme === "dark" || (theme !== "light" && matchMedia("(prefers-color-scheme: dark)").matches);
  document.documentElement.classList.toggle("dark", dark);
})();
