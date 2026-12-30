"use strict";
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

// src/main.ts
var main_exports = {};
__export(main_exports, {
  default: () => AttachmentAutoCleanupPlugin
});
module.exports = __toCommonJS(main_exports);
var import_view = require("@codemirror/view");
var import_obsidian = require("obsidian");
var LOCAL_DELAY = 3e4;
var SYNC_DELAY = 10 * 6e4;
var SETTLE = 2e3;
var STORAGE_KEY = "attachment-auto-cleanup:v1";
function stamp(file) {
  const { ctime, mtime, size } = file.stat;
  return `${ctime}:${mtime}:${size}`;
}
function isNote(file) {
  return file instanceof import_obsidian.TFile && file.extension.toLowerCase() === "md";
}
function watched(path) {
  const parts = path.toLowerCase().replace(/\\/g, "/").split("/");
  return !parts.pop().endsWith(".md") && parts.includes("attachments");
}
var AttachmentAutoCleanupPlugin = class extends import_obsidian.Plugin {
  notes = /* @__PURE__ */ new Map();
  pending = /* @__PURE__ */ new Map();
  edited = /* @__PURE__ */ new WeakMap();
  cuts = /* @__PURE__ */ new WeakMap();
  changed = /* @__PURE__ */ new Map();
  seen = /* @__PURE__ */ new WeakSet();
  ready = false;
  quietUntil = 0;
  dirty = false;
  revision = 0;
  storageWarning = false;
  onload() {
    const { metadataCache, vault, workspace } = this.app;
    this.addCommand({
      id: "show-pending",
      name: "\u67E5\u770B\u5F85\u6E05\u7406\u9644\u4EF6",
      callback: () => this.showPending()
    });
    this.registerEditorExtension(import_view.EditorView.updateListener.of((update) => {
      if (!update.docChanged) return;
      for (const tr of update.transactions) {
        const note = tr.startState.field(import_obsidian.editorInfoField, false)?.file;
        if (!note || !isNote(note) || !tr.docChanged) continue;
        if (!["delete", "input", "move", "undo", "redo"].some((kind) => tr.isUserEvent(kind))) continue;
        this.edited.set(note, { at: Date.now(), doc: tr.newDoc });
        this.quietUntil = Math.max(this.quietUntil, Date.now() + SETTLE);
        if (tr.isUserEvent("delete.cut")) {
          tr.changes.iterChanges((from, to) => {
            if (to > from) this.protectCut(note, tr.startState.doc.sliceString(from, to));
          });
        }
      }
    }));
    const onCut = (event) => {
      const view = workspace.getActiveViewOfType(import_obsidian.MarkdownView);
      if (view?.file && view.containerEl.contains(event.target)) {
        this.protectCut(view.file, view.editor.getSelection());
      }
    };
    const documents = /* @__PURE__ */ new Set();
    const listen = (doc) => {
      if (documents.has(doc)) return;
      doc.addEventListener("cut", onCut, true);
      documents.add(doc);
    };
    const unlisten = (doc) => {
      doc.removeEventListener("cut", onCut, true);
      documents.delete(doc);
    };
    listen(document);
    this.registerEvent(workspace.on("window-open", (_, win) => listen(win.document)));
    this.registerEvent(workspace.on("window-close", (_, win) => unlisten(win.document)));
    this.register(() => documents.forEach(unlisten));
    this.registerEvent(metadataCache.on("changed", (file, data) => {
      if (!this.ready || !isNote(file)) return;
      if (this.cuts.has(file) && workspace.getLeavesOfType("markdown").some(
        ({ view }) => view instanceof import_obsidian.MarkdownView && view.file === file && view.editor.getValue() !== data
      )) return;
      const edit = this.edited.get(file);
      const local = !!edit && Date.now() - edit.at < 1e4 && edit.doc.toString() === data.replace(/\r\n/g, "\n");
      this.changed.set(file, local);
      if (local) this.edited.delete(file);
    }));
    this.registerEvent(metadataCache.on("resolve", (file) => {
      if (this.ready && isNote(file)) this.reconcile(file);
    }));
    this.registerEvent(metadataCache.on("resolved", () => this.persist()));
    this.registerEvent(vault.on("modify", (file) => {
      if (isNote(file)) this.quietUntil = Math.max(this.quietUntil, Date.now() + SETTLE);
      else {
        this.cancel(file.path);
        this.persist();
      }
    }));
    this.registerEvent(vault.on("delete", (file) => {
      if (isNote(file)) this.changed.delete(file);
      this.forget(file.path);
    }));
    this.registerEvent(vault.on("rename", (file, oldPath) => {
      const previous = this.notes.get(oldPath);
      if (previous && isNote(file)) this.notes.set(file.path, previous);
      this.forget(oldPath);
      if (isNote(file)) this.seen.add(file);
    }));
    workspace.onLayoutReady(() => {
      workspace.iterateAllLeaves(({ view }) => listen(view.containerEl.ownerDocument));
      this.start();
    });
  }
  start() {
    const { vault } = this.app;
    let saved = null;
    try {
      saved = this.app.loadLocalStorage(STORAGE_KEY);
      this.notes = new Map(saved?.notes ?? []);
      this.revision = saved?.revision ?? 0;
    } catch (error) {
      console.warn("[attachment-auto-cleanup] Cannot read previous state", error);
      saved = null;
    }
    this.ready = true;
    this.quietUntil = Date.now() + LOCAL_DELAY;
    for (const path of this.notes.keys()) {
      if (!isNote(vault.getAbstractFileByPath(path))) this.notes.delete(path);
    }
    for (const item of saved?.pending ?? []) {
      if (Number.isFinite(item.due)) this.schedule(item);
    }
    for (const note of vault.getMarkdownFiles()) this.reconcile(note);
    this.dirty = true;
    this.persist();
  }
  onunload() {
    this.persist();
    this.ready = false;
    for (const job of this.pending.values()) window.clearTimeout(job.timer);
    this.pending.clear();
    this.changed.clear();
  }
  persist() {
    if (!this.ready || !this.dirty) return;
    const data = {
      revision: ++this.revision,
      notes: Array.from(this.notes),
      pending: Array.from(this.pending.values(), ({ path, stamp: stamp2, source, due }) => ({ path, stamp: stamp2, source, due }))
    };
    try {
      this.app.saveLocalStorage(STORAGE_KEY, data);
      if (this.app.loadLocalStorage(STORAGE_KEY)?.revision !== this.revision) {
        throw new Error("Local storage write did not persist");
      }
      this.dirty = false;
    } catch (error) {
      this.app.saveLocalStorage(STORAGE_KEY, null);
      if (!this.storageWarning) new import_obsidian.Notice("\u65E0\u6CD5\u4FDD\u5B58\u9644\u4EF6\u6E05\u7406\u8BB0\u5F55\uFF0C\u91CD\u542F\u540E\u53EF\u80FD\u65E0\u6CD5\u63A5\u7EED\u68C0\u67E5\u3002");
      this.storageWarning = true;
      console.warn("[attachment-auto-cleanup] Cannot save local state", error);
    }
  }
  showPending() {
    const modal = new import_obsidian.Modal(this.app);
    modal.setTitle("\u5F85\u6E05\u7406\u9644\u4EF6");
    const render = () => {
      modal.contentEl.empty();
      if (!this.pending.size) {
        modal.contentEl.createEl("p", { text: "\u76EE\u524D\u6CA1\u6709\u5F85\u6E05\u7406\u7684\u9644\u4EF6\u3002" });
        return;
      }
      modal.contentEl.createEl("p", { text: "\u5230\u65F6\u95F4\u540E\u4F1A\u518D\u6B21\u68C0\u67E5\u5168\u5E93\u5F15\u7528\u3002\u9009\u62E9\u201C\u4FDD\u7559\u201D\u53EF\u53D6\u6D88\u672C\u6B21\u6E05\u7406\u3002" });
      const jobs = Array.from(this.pending.values()).sort((a, b) => a.due - b.due);
      for (const job of jobs) {
        const date = new Date(Math.max(this.quietUntil, job.due)).toLocaleString();
        new import_obsidian.Setting(modal.contentEl).setName(job.path).setDesc(`\u6765\u81EA ${job.source} \xB7 \u9884\u8BA1 ${date} \u590D\u67E5`).addButton((button) => button.setButtonText("\u4FDD\u7559").onClick(() => {
          if (this.pending.get(job.path) === job) this.cancel(job.path);
          this.persist();
          render();
        }));
      }
    };
    render();
    modal.open();
  }
  protectCut(note, removed) {
    const previous = this.notes.get(note.path);
    const decoded = removed.replace(/(?:%[0-9a-f]{2})+/gi, (group) => {
      try {
        return decodeURIComponent(group);
      } catch {
        return group;
      }
    });
    const text = (removed + "\n" + decoded).normalize().toLowerCase();
    const protectedPaths = this.cuts.get(note) ?? /* @__PURE__ */ new Set();
    const paths = previous?.refs.map(([path]) => path) ?? [];
    const matches = [...paths, ...protectedPaths, ...this.pending.keys()].filter((path) => text.includes(path.split("/").pop().normalize().toLowerCase()));
    for (const path of matches.length ? matches : paths) {
      protectedPaths.add(path);
      this.cancel(path);
    }
    this.cuts.set(note, protectedPaths);
    this.changed.delete(note);
    if (previous) previous.refs = previous.refs.filter(([path]) => !protectedPaths.has(path));
    this.dirty = true;
    this.persist();
  }
  reconcile(note) {
    const { metadataCache, vault } = this.app;
    const outgoing = metadataCache.resolvedLinks[note.path];
    if (!outgoing || vault.getAbstractFileByPath(note.path) !== note) return;
    const local = this.changed.get(note);
    const changed = this.changed.delete(note);
    const first = !this.seen.has(note);
    this.seen.add(note);
    if (!changed && this.cuts.has(note)) return;
    const previous = this.notes.get(note.path);
    const refs = [];
    for (const [path, count] of Object.entries(outgoing)) {
      if (count <= 0 || !watched(path)) continue;
      this.cancel(path);
      const file = vault.getAbstractFileByPath(path);
      if (file instanceof import_obsidian.TFile) refs.push([path, stamp(file)]);
    }
    if (changed) this.cuts.delete(note);
    const version = stamp(note);
    if (previous && (changed || first && previous.stamp !== version)) {
      const due = Date.now() + (changed && local ? LOCAL_DELAY : SYNC_DELAY);
      for (const [path, fingerprint] of previous.refs) {
        if (outgoing[path] > 0 || this.referenced(path)) continue;
        this.schedule({ path, stamp: fingerprint, source: note.path, due });
      }
    }
    if (refs.length) this.notes.set(note.path, { stamp: version, refs });
    else this.notes.delete(note.path);
    if (refs.length || previous) this.dirty = true;
  }
  referenced(path) {
    return Object.values(this.app.metadataCache.resolvedLinks).some((links) => links?.[path] > 0);
  }
  forget(path) {
    if (this.notes.delete(path)) this.dirty = true;
    this.cancel(path);
    for (const job of this.pending.values()) {
      if (job.source === path) this.cancel(job.path);
    }
    this.persist();
  }
  cancel(path) {
    const job = this.pending.get(path);
    if (!job) return;
    window.clearTimeout(job.timer);
    this.pending.delete(path);
    this.dirty = true;
  }
  schedule(item) {
    const { vault } = this.app;
    const file = vault.getAbstractFileByPath(item.path);
    if (!(file instanceof import_obsidian.TFile) || !watched(item.path) || stamp(file) !== item.stamp) return;
    if (!isNote(vault.getAbstractFileByPath(item.source))) return;
    this.cancel(item.path);
    const job = { ...item, file, timer: 0 };
    this.pending.set(item.path, job);
    this.dirty = true;
    this.arm(job);
  }
  arm(job) {
    const delay = Math.max(job.due, this.quietUntil) - Date.now();
    job.timer = window.setTimeout(() => void this.finish(job), Math.max(0, delay));
  }
  async finish(job) {
    if (!this.ready || this.pending.get(job.path) !== job) return;
    const { vault, metadataCache, fileManager } = this.app;
    const cache = metadataCache;
    if (this.changed.size || cache.isCacheClean?.() === false || vault.getMarkdownFiles().some((note) => !metadataCache.resolvedLinks[note.path])) {
      if (Date.now() > job.due + SYNC_DELAY && Date.now() >= this.quietUntil) {
        this.cancel(job.path);
        this.persist();
        return;
      }
      this.quietUntil = Math.max(this.quietUntil, Date.now() + SETTLE);
    }
    if (Date.now() < Math.max(job.due, this.quietUntil)) return this.arm(job);
    this.cancel(job.path);
    this.persist();
    if (job.file !== vault.getAbstractFileByPath(job.path) || job.file.path !== job.path || stamp(job.file) !== job.stamp || !watched(job.path) || !isNote(vault.getAbstractFileByPath(job.source)) || this.referenced(job.path)) return;
    try {
      if (await fileManager.trashFile(job.file)) {
        new import_obsidian.Notice(`\u5DF2\u81EA\u52A8\u6E05\u7406\u672A\u5F15\u7528\u7684\u9644\u4EF6\uFF1A${job.file.name}`, 4e3);
      }
    } catch (error) {
      console.error("[attachment-auto-cleanup] Could not remove attachment", error);
      new import_obsidian.Notice(`\u9644\u4EF6\u6E05\u7406\u5931\u8D25\uFF1A${job.file.name}`);
    }
  }
};
