import { mount, type Component } from "svelte";
import "@pdmux/ui/styles.css";
import "./harness.css";
const query = new URLSearchParams(location.search);
document.documentElement.lang = query.get("lang") ?? "en";
document.documentElement.classList.toggle("dark", query.has("dark"));
const target = document.getElementById("app");
// A terminal window is its real page; anything else is the shell's markup around the panel.
const load = query.get("part") === "window" ? import("./Window.svelte") : import("./Shell.svelte");
void load.then((module) => {
  if (target) mount(module.default as Component, { target });
});
