import "./app.css";
import "./lib/settings.svelte"; // tema sınıfı ilk çizimden önce uygulanır
import { mount } from "svelte";
import App from "./App.svelte";
import { ready } from "./lib/i18n.svelte";

await ready; // seçili dilin sözlüğü (İngilizce değilse) ilk çizimden önce yüklenir

export default mount(App, { target: document.getElementById("app")! });
