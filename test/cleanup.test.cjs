// Run with node --test test/cleanup.test.cjs after npm install and building main.js.
// No vault, OS clipboard, real timers or filesystem writes are used.
const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { readFileSync } = require("node:fs");
const { runInNewContext } = require("node:vm");
const { EditorSelection, EditorState, StateField } = require("@codemirror/state");

const code = readFileSync(require.resolve("../main.js"), "utf8");
const source = "原笔记.md";
const dest = "目标笔记.md";
const image = "attachments/示例 图.png";
const pdf = "attachments/报告.pdf";
const later = 600_000;
const day = 86_400_000;
const wiki = path => `![[${path}]]`;

function clock() {
  let now = 1_800_000_000_000;
  let id = 0;
  const timers = new Map();
  return {
    Date: class extends Date {
      constructor(...args) { super(...(args.length ? args : [now])); }
      static now() { return now; }
    },
    setTimeout(fn, ms) { timers.set(++id, { fn, at: now + ms }); return id; },
    clearTimeout(key) { timers.delete(key); },
    async tick(ms) {
      // Let async callbacks and their Promise continuations finish between timers.
      const end = now + ms;
      for (;;) {
        await new Promise(resolve => setImmediate(resolve));
        const next = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
        if (!next || next[1].at > end) break;
        timers.delete(next[0]);
        now = next[1].at;
        next[1].fn();
      }
      now = end;
    }
  };
}

class TFile {
  constructor(path, time) {
    this.path = path;
    this.name = path.split("/").pop();
    this.extension = path.split(".").pop();
    this.stat = { ctime: time, mtime: time, size: 1234 };
  }
}
class MarkdownView {}
class Plugin {
  cleanups = [];
  extensions = [];
  commands = [];
  addCommand(command) { this.commands.push(command); }
  constructor(app) { this.app = app; }
  register(fn) { this.cleanups.push(fn); }
  registerEvent(ref) { this.register(ref); }
  registerEditorExtension(listener) { this.extensions.push(listener); }
  registerDomEvent(el, event, fn, opts) {
    el.addEventListener(event, fn, opts);
    this.register(() => el.removeEventListener(event, fn, opts));
  }
  unload() { this.onunload(); this.cleanups.forEach(fn => fn()); }
}
function events() {
  const bus = new EventEmitter();
  return {
    on(name, fn) { bus.on(name, fn); return () => bus.off(name, fn); },
    trigger: bus.emit.bind(bus)
  };
}

async function setup(from = [image], to = [], linkText = wiki) {
  const time = clock();
  const document = new EventTarget();
  const window = { ...time, document };
  document.defaultView = window;
  const view = new MarkdownView();
  const editorInfoField = StateField.define({ create: () => view, update: value => value });
  const buttons = [];
  class Modal {
    contentEl = { empty() { buttons.length = 0; }, createEl() {} };
    setTitle() {}
    open() {}
  }
  class Setting {
    setName() { return this; }
    setDesc() { return this; }
    addButton(setup) {
      setup({ setButtonText() { return this; }, onClick(fn) { buttons.push(fn); } });
    }
  }
  const obsidian = { Plugin, TFile, MarkdownView, editorInfoField, Notice: class {}, Modal, Setting };
  const cm = { EditorView: { updateListener: { of: fn => fn } } };
  const module = { exports: {} };
  const errors = [];
  runInNewContext(code, {
    module, window, document, activeDocument: document, activeWindow: window, ...time,
    console: { log() {}, warn() {}, error(...args) { errors.push(args.join(" ")); } },
    require(id) {
      if (id === "@codemirror/view") return cm;
      assert.equal(id, "obsidian");
      return obsidian;
    }
  }, { filename: "main.js" });
  const paths = [source, dest, ...from, ...to, "attachments/原有孤立附件.bin"];
  const files = new Map(paths.map(p => [p, new TFile(p, time.Date.now() - 1_000)]));
  const vault = {
    ...events(),
    getFiles: () => [...files.values()],
    getAbstractFileByPath: path => files.get(path) ?? null,
    getMarkdownFiles: () => [...files.values()].filter(file => file.extension === "md")
  };
  const resolvedLinks = {};
  const metadataCache = {
    ...events(), resolvedLinks, unresolvedLinks: {},
    getFirstLinkpathDest: path => files.get(path) ?? null
  };
  const contents = {};
  view.file = files.get(source);
  view.containerEl = { ownerDocument: document, contains: () => true };
  let selection = "";
  view.editor = {
    getValue: () => contents[view.file.path],
    getSelection: () => selection,
    somethingSelected: () => !!selection
  };
  const workspace = {
    ...events(), layoutReady: true, onLayoutReady: fn => fn(),
    getActiveFile: () => view.file,
    getActiveViewOfType: type => type === MarkdownView ? view : null,
    iterateAllLeaves: fn => fn({ view }),
    getLeavesOfType: type => type === "markdown" ? [{ view }] : []
  };
  const removed = [];
  const fileManager = {
    async trashFile(file) {
      removed.push(file.path);
      files.delete(file.path);
      vault.trigger("delete", file);
      return true;
    }
  };
  // Keep serialized data, files and the clock across plugin instances.
  const storage = new Map();
  const app = {
    vault, metadataCache, workspace, fileManager,
    loadLocalStorage: key => JSON.parse(storage.get(key) ?? "null"),
    saveLocalStorage(key, value) {
      if (value == null) storage.delete(key);
      else storage.set(key, JSON.stringify(value));
    }
  };
  let plugin;
  async function start() {
    assert.equal(plugin, undefined);
    plugin = new module.exports.default(app);
    await plugin.onload();
    metadataCache.trigger("resolved");
  }
  function transaction(tr) {
    for (const fn of plugin.extensions) {
      fn({ transactions: [tr], docChanged: tr.docChanged, startState: tr.startState, state: tr.state });
    }
    contents[view.file.path] = tr.newDoc.toString();
  }
  // Only local edits arrive as CodeMirror user transactions. Remote edits go
  // straight to the vault and index, including when Obsidian was closed.
  function edit(path, links) {
    view.file = files.get(path);
    const text = links.map(linkText).join("\n");
    const prev = contents[path];
    if (prev !== text) {
      const state = EditorState.create({ doc: prev, extensions: [editorInfoField] });
      transaction(state.update({
        changes: { from: 0, to: prev.length, insert: text },
        userEvent: text.length < prev.length ? "delete.backward" : "input.type"
      }));
    }
    index(path, links);
  }
  // "changed" may see the old index; "resolve" and "resolved" see the new one.
  function index(path, links, initial = false) {
    const file = files.get(path);
    contents[path] = links.map(linkText).join("\n");
    file.stat.size = Buffer.byteLength(contents[path]);
    if (!initial) {
      file.stat.mtime = Math.max(time.Date.now(), file.stat.mtime + 1);
      vault.trigger("modify", file);
      metadataCache.trigger("changed", file, contents[path], {});
    }
    const counts = resolvedLinks[path] = {};
    for (const link of links) counts[link] = (counts[link] ?? 0) + 1;
    metadataCache.trigger("resolve", file);
    metadataCache.trigger("resolved");
  }
  index(source, from, true);
  index(dest, to, true);
  for (const note of vault.getMarkdownFiles()) resolvedLinks[note.path] ??= {};
  await start();
  return {
    removed, edit, start, external: index,
    keepFirst() {
      plugin.commands.find(cmd => cmd.id === "show-pending").callback();
      buttons[0]();
    },
    indexing(active) { metadataCache.isCacheClean = () => !active; },
    async tick(ms = later) {
      await time.tick(ms);
      assert.deepEqual(errors, []);
    },
    nativeCut(text) {
      view.file = files.get(source);
      selection = text;
      document.dispatchEvent(new Event("cut"));
      selection = "";
    },
    cutViaDocument() {
      selection = view.editor.getValue();
      document.dispatchEvent(new Event("cut"));
      selection = "";
      edit(source, []);
    },
    // A real CodeMirror transaction. The caller chooses when indexing catches up.
    cutViaTransaction(lines) {
      view.file = files.get(source);
      const state = EditorState.create({
        doc: contents[source],
        extensions: [editorInfoField, EditorState.allowMultipleSelections.of(true)]
      });
      const ranges = lines.map(number => {
        const { from, to } = state.doc.line(number);
        return EditorSelection.range(from, to);
      });
      const startState = state.update({ selection: EditorSelection.create(ranges) }).state;
      const tr = startState.update(startState.replaceSelection(""), { userEvent: "delete.cut" });
      assert.equal(tr.changes.empty, false);
      assert.equal(startState.selection.ranges.length, lines.length);
      transaction(tr);
    },
    replace(path) {
      const old = files.get(path);
      files.delete(path);
      vault.trigger("delete", old);
      files.set(path, new TFile(path, time.Date.now()));
      vault.trigger("create", files.get(path));
    },
    unload() {
      plugin.unload();
      plugin = undefined;
    }
  };
}

test("删除最后一条引用后有约 30 秒宽限期，之后只回收一次", async () => {
  const t = await setup();
  t.edit(source, []);
  await t.tick(29_000);
  assert.deepEqual(t.removed, []);
  await t.tick(6_000);
  assert.deepEqual(t.removed, [image]);
});

test("宽限期内撤销，恢复的链接继续生效", async () => {
  const t = await setup();
  t.edit(source, []);
  await t.tick(8_000);
  t.edit(source, [image]);
  await t.tick();
  assert.deepEqual(t.removed, []);
  t.edit(source, []);
  await t.tick();
  assert.deepEqual(t.removed, [image]);
});

test("同一笔记重复引用和其他笔记的引用都能保护附件", async () => {
  const t = await setup([image, image, pdf], [pdf]);
  t.edit(source, [image]);
  await t.tick();
  assert.deepEqual(t.removed, []);
  t.edit(dest, []);
  await t.tick();
  assert.deepEqual(t.removed, [pdf]);
});

test("未捕获剪切事件时，在宽限期内移到其他笔记也安全", async () => {
  const t = await setup();
  t.edit(source, []);
  await t.tick(8_000);
  t.edit(dest, [image]);
  await t.tick();
  assert.deepEqual(t.removed, []);
});

test("CodeMirror 剪切后隔天跨笔记粘贴，再次正常删除可回收", async () => {
  const t = await setup();
  t.cutViaTransaction([1]);
  t.edit(source, []);
  await t.tick(day);
  assert.deepEqual(t.removed, []);
  t.edit(dest, [image]);
  await t.tick();
  t.edit(dest, []);
  await t.tick();
  assert.deepEqual(t.removed, [image]);
});

test("剪切图片后又普通删除 PDF，同一轮索引只清理 PDF", async () => {
  const t = await setup([image, pdf]);
  t.nativeCut(wiki(image));
  t.cutViaTransaction([1]);
  t.edit(source, []);
  await t.tick();
  assert.deepEqual(t.removed, [pdf]);
});

test("文件尚未索引时就退出，下一次启动仍识别先前的剪切", async () => {
  const t = await setup();
  t.cutViaTransaction([1]);
  t.unload();
  t.external(source, []);
  await t.start();
  await t.tick(day);
  assert.deepEqual(t.removed, []);
});

test("一个附件在目标笔记刚粘贴就再次剪切，即使尚未索引也要取消旧任务", async () => {
  const t = await setup([], [image]);
  t.edit(dest, []);
  await t.tick(8_000);
  t.nativeCut(wiki(image));
  await t.tick(day);
  assert.deepEqual(t.removed, []);
});

test("CodeMirror 多选剪切带别名的 Wiki 链接，所有剪切的附件都长期保留", async () => {
  const t = await setup([image, pdf], [], path => `![[${path}|别名]]`);
  t.cutViaTransaction([1, 2]);
  t.edit(source, []);
  await t.tick(day);
  assert.deepEqual(t.removed, []);
});

test("文档 cut 保护 URL 编码的 Markdown 附件，同笔记隔天粘贴后再普通删除可回收", async () => {
  const t = await setup([image], [], path => `![图](${encodeURI(path)})`);
  t.cutViaDocument();
  await t.tick(day);
  assert.deepEqual(t.removed, []);
  t.edit(source, [image]);
  await t.tick();
  t.edit(source, []);
  await t.tick();
  assert.deepEqual(t.removed, [image]);
});

test("仅清理 attachments 目录下的非 Markdown 附件", async () => {
  const nested = "目录/attachments/子目录/表格.xlsx";
  const t = await setup([nested, "attachments/说明.md", "其他/图片.png", "根目录.pdf"]);
  t.edit(source, []);
  await t.tick();
  assert.deepEqual(t.removed, [nested]);
});

test("等待期间同路径的新文件不会被旧任务回收", async () => {
  const t = await setup();
  t.edit(source, []);
  await t.tick(8_000);
  t.replace(image);
  await t.tick();
  assert.deepEqual(t.removed, []);
});

test("卸载会取消待处理的清理任务", async () => {
  const t = await setup();
  t.edit(source, []);
  await t.tick(8_000);
  t.unload();
  await t.tick();
  assert.deepEqual(t.removed, []);
});

async function expectAfterSyncDelay(t, elapsed = 0) {
  await t.tick(599_000 - elapsed);
  assert.deepEqual(t.removed, []);
  await t.tick(6_000);
  assert.deepEqual(t.removed, [image]);
}

test("首次启动和无更改重启都不清理原有孤立附件", async () => {
  const t = await setup([]);
  await t.tick(day);
  t.unload();
  await t.start();
  await t.tick(day);
  assert.deepEqual(t.removed, []);
});

test("外部同步移除引用，约 10 分钟后回收", async () => {
  const t = await setup();
  t.external(source, []);
  await expectAfterSyncDelay(t);
});

test("复查时还有其他笔记正在索引，等索引完成再判断", async () => {
  const t = await setup();
  t.external(source, []);
  t.indexing(true);
  await t.tick(615_000);
  assert.deepEqual(t.removed, []);
  t.external(dest, [image]);
  t.indexing(false);
  await t.tick(day);
  assert.deepEqual(t.removed, []);
});

test("点保留仅取消本次清理，重启后仍有效", async () => {
  const t = await setup();
  t.external(source, []);
  t.keepFirst();
  t.unload();
  await t.start();
  await t.tick(day);
  assert.deepEqual(t.removed, []);
  t.edit(source, [image]);
  t.edit(source, []);
  await t.tick(35_000);
  assert.deepEqual(t.removed, [image]);
});

test("本机编辑和外部同步同时到达，两篇笔记分别计算宽限期", async () => {
  const t = await setup([image], [pdf]);
  t.edit(dest, []);
  t.external(source, []);
  await t.tick(35_000);
  assert.deepEqual(t.removed, [pdf]);
  await t.tick(570_000);
  assert.deepEqual(t.removed, [pdf, image]);
});

test("外部同步分两次到达，第 9 分钟另一篇笔记恢复引用", async () => {
  const t = await setup();
  t.external(source, []);
  await t.tick(540_000);
  assert.deepEqual(t.removed, []);
  t.external(dest, [image]);
  await t.tick(day);
  assert.deepEqual(t.removed, []);
});

test("关闭期间同步移除引用，从重启检测到变化时开始 10 分钟倒计时", async () => {
  const t = await setup();
  t.unload();
  await t.tick(3_000);
  t.external(source, []);
  await t.tick(day);
  await t.start();
  await expectAfterSyncDelay(t);
});

test("外部同步后等待 4 分钟，关闭 1 分钟，重启保留剩余 5 分钟", async () => {
  const t = await setup();
  t.external(source, []);
  await t.tick(240_000);
  t.unload();
  await t.tick(60_000);
  await t.start();
  await expectAfterSyncDelay(t, 300_000);
});

test("关闭时有待处理任务，重启时已过期也至少再等约 30 秒", async () => {
  const t = await setup();
  t.external(source, []);
  await t.tick(60_000);
  t.unload();
  await t.tick(day);
  await t.start();
  await t.tick(29_000);
  assert.deepEqual(t.removed, []);
  await t.tick(6_000);
  assert.deepEqual(t.removed, [image]);
});

test("剪切附件后立即关闭，隔天重启也不会将其当成外部删除", async () => {
  const t = await setup();
  t.cutViaTransaction([1]);
  t.edit(source, []);
  t.unload();
  await t.tick(day);
  await t.start();
  await t.tick(day);
  assert.deepEqual(t.removed, []);
});

test("关闭期间另一篇笔记引入附件，重启取消旧任务", async () => {
  const t = await setup();
  t.external(source, []);
  await t.tick(60_000);
  t.unload();
  t.external(dest, [image]);
  await t.start();
  await t.tick(day);
  assert.deepEqual(t.removed, []);
});

test("关闭期间替换了同路径附件，重启后旧任务不可回收新文件", async () => {
  const t = await setup();
  t.external(source, []);
  await t.tick(60_000);
  t.unload();
  t.replace(image);
  await t.start();
  await t.tick(day);
  assert.deepEqual(t.removed, []);
});
