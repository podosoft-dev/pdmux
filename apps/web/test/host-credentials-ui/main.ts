import { mount } from "svelte";
import "./harness.css";
import "@pdmux/ui/styles.css";
import Harness from "./Harness.svelte";
const query = new URLSearchParams(location.search);
document.documentElement.lang = query.get("lang") ?? "en";
document.documentElement.classList.toggle("dark", query.has("dark"));
const target = document.getElementById("app");
if (target) mount(Harness, { target });
