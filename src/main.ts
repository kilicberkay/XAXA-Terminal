import "./app.css";
import "./lib/settings.svelte"; // tema sınıfı ilk çizimden önce uygulanır
import { mount } from "svelte";
import App from "./App.svelte";

export default mount(App, { target: document.getElementById("app")! });
