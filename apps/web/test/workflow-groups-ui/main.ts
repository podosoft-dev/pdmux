import { setMode } from "mode-watcher";
import { mount } from "svelte";
import "./harness.css";
import Harness from "./Harness.svelte";
const query = new URLSearchParams(location.search);
document.documentElement.lang = query.get("lang") ?? "en";
document.documentElement.classList.toggle("dark", query.has("dark"));
// The canvas takes its theme from the mode watcher, not from the class.
setMode(query.has("dark") ? "dark" : "light");
const target = document.getElementById("app");
if (target) mount(Harness, { target });
