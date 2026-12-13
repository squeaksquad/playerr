import { mount } from "svelte";
import "./app.css";
// First, so the browser's install offer (beforeinstallprompt) is caught even if it fires early.
import "./lib/install.svelte.ts";
import App from "./App.svelte";

const app = mount(App, { target: document.getElementById("app")! });

// Keeps a copy of the app on the device so albums kept for offline listening
// open without a connection (service-worker.js; production builds only).
if (import.meta.env.PROD && "serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => {});
export default app;
