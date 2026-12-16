import { mount } from "svelte";
import "./harness.css";
import "@pdmux/ui/styles.css";
import Harness from "./Harness.svelte";
const target = document.getElementById("app");
if (target) mount(Harness, { target });

// For the timing spec: the same function the button calls.
import { copyWholeFile } from "../../src/lib/dashboard/file-copy";
(window as unknown as { __copyWholeFile: typeof copyWholeFile }).__copyWholeFile = copyWholeFile;
