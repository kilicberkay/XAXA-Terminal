import "./app.css";
import "./lib/settings.svelte"; // theme class is applied before the first render
import { mount } from "svelte";
import App from "./App.svelte";
import { ready } from "./lib/i18n.svelte";

await ready; // the selected language's dictionary (unless English) loads before the first render

export default mount(App, { target: document.getElementById("app")! });
