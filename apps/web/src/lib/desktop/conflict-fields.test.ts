import { describe, expect, it } from "vitest";
import type { SyncRecord } from "@pdmux/desktop-protocol";
import { conflictFields, type ConflictWords } from "./conflict-fields.js";

const words: ConflictWords = {
  name: "Label", address: "Address", description: "Description", tags: "Tags", services: "Services", repositories: "Git repositories", order: "Order", state: "State",
  theme: "App theme", themes: { light: "Light", dark: "Dark", system: "System" }, language: "Language", languages: { en: "English", ko: "Korean" },
  widgets: { agents: "Coding agents", resources: "Resources", links: "Service links" }, card: "Card", expanded: "Expanded", collapsed: "Collapsed",
  on: "On", off: "Off", none: "None", deleted: "Deleted",
};
const service = { id: "6c0f0a39-6f43-4b1e-9d0f-6c3d2c1b0a01", label: "web", port: 5173, probe: "http", path: "/", urlTemplate: null, sortOrder: 0, enabled: true };
const root = { id: "6c0f0a39-6f43-4b1e-9d0f-6c3d2c1b0a02", path: "~/code", sortOrder: 0, enabled: true };
const host = { label: "build-box", address: null, description: null, tags: ["desk"], sortOrder: 0, enabled: true, services: [service], roots: [root] };
const record = (kind: SyncRecord["kind"], value: SyncRecord["value"]): SyncRecord => ({ key: "host:8e8ad960:127e5a71", kind, origin: "8e8ad960", value });
const between = (kind: SyncRecord["kind"], local: SyncRecord["value"], server: SyncRecord["value"]) => conflictFields({ local: record(kind, local), server: record(kind, server) }, words);

describe("[TC-PDDESKTOP-117] what a synchronization conflict is about", () => {
  it("names only the fields of a host that differ, and says none for an empty one", () => {
    expect(between("host", host, { ...host, label: "build-box-2", address: "10.0.0.5", tags: ["desk", "lab"], enabled: false })).toEqual([
      { name: "Label", local: "build-box", server: "build-box-2" }, { name: "Address", local: "None", server: "10.0.0.5" },
      { name: "Tags", local: "desk", server: "desk, lab" }, { name: "State", local: "On", server: "Off" },
    ]);
  });
  it("lists services and folders in their order, with what can differ in them and without their ids", () => {
    const second = { ...service, id: "6c0f0a39-6f43-4b1e-9d0f-6c3d2c1b0a03", label: "db", port: 5432, probe: "none", path: "", sortOrder: 1, enabled: false };
    const found = between("host", { ...host, services: [second, service] }, { ...host, services: [{ ...service, urlTemplate: "https://{host}/app" }], roots: [] });
    expect(found).toEqual([
      { name: "Services", local: "web · 5173 · http · /\ndb · 5432 · Off", server: "web · 5173 · http · / · https://{host}/app" },
      { name: "Git repositories", local: "~/code", server: "None" },
    ]);
    expect(JSON.stringify(found)).not.toContain("6c0f0a39");
  });
  it("says which side deleted the host", () => {
    expect(between("host", null, host)).toEqual([{ name: "Label", local: "Deleted", server: "build-box" }]);
    expect(between("host", host, null)).toEqual([{ name: "Label", local: "build-box", server: "Deleted" }]);
  });
  it("reads a card nobody set by its defaults", () => {
    const widgets = (set: object) => ({ hostKey: "host:8e8ad960:127e5a71", widgets: { ...set } });
    expect(between("widgets", widgets({ links: true, open: true, order: 0 }), null)).toEqual([
      { name: "Service links", local: "On", server: "Off" }, { name: "Card", local: "Expanded", server: "Collapsed" }, { name: "Order", local: "1", server: "None" },
    ]);
    expect(between("widgets", widgets({ agents: true }), widgets({}))).toEqual([]);
  });
  it("names the theme and the language as the settings do", () => {
    expect(between("appearance", { theme: "dark", locale: "en" }, { theme: "system", locale: "ko" })).toEqual([
      { name: "App theme", local: "Dark", server: "System" }, { name: "Language", local: "English", server: "Korean" },
    ]);
  });
  it("is empty when nothing a person sees differs", () => {
    expect(between("host", host, { ...host, services: [{ ...service, id: root.id, sortOrder: 4 }] })).toEqual([]);
  });
});
