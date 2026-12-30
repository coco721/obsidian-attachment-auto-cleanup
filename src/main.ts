import { EditorView } from "@codemirror/view";
import type { Text } from "@codemirror/state";
import { editorInfoField, MarkdownView, Modal, Notice, Plugin, Setting, TAbstractFile, TFile } from "obsidian";

const LOCAL_DELAY = 30_000;
const SYNC_DELAY = 10 * 60_000;
const SETTLE = 2_000;
const STORAGE_KEY = "attachment-auto-cleanup:v1";

type Reference = [path: string, stamp: string];
type Snapshot = { stamp: string; refs: Reference[] };
type Candidate = { path: string; stamp: string; source: string; due: number };
type Pending = Candidate & { file: TFile; timer: number };
type Saved = { notes: [string, Snapshot][]; pending: Candidate[]; revision: number };

function stamp(file: TFile): string {
	const { ctime, mtime, size } = file.stat;
	return `${ctime}:${mtime}:${size}`;
}

function isNote(file: TAbstractFile | null): file is TFile {
	return file instanceof TFile && file.extension.toLowerCase() === "md";
}

function watched(path: string): boolean {
	const parts = path.toLowerCase().replace(/\\/g, "/").split("/");
	return !parts.pop()!.endsWith(".md") && parts.includes("attachments");
}

export default class AttachmentAutoCleanupPlugin extends Plugin {
	private notes = new Map<string, Snapshot>();
	private pending = new Map<string, Pending>();
	private edited = new WeakMap<TFile, { at: number; doc: Text }>();
	private cuts = new WeakMap<TFile, Set<string>>();
	private changed = new Map<TFile, boolean>();
	private seen = new WeakSet<TFile>();
	private ready = false;
	private quietUntil = 0;
	private dirty = false;
	private revision = 0;
	private storageWarning = false;

	onload(): void {
		const { metadataCache, vault, workspace } = this.app;
		this.addCommand({
			id: "show-pending",
			name: "查看待清理附件",
			callback: () => this.showPending(),
		});
		this.registerEditorExtension(EditorView.updateListener.of(update => {
			if (!update.docChanged) return;
			for (const tr of update.transactions) {
				const note = tr.startState.field(editorInfoField, false)?.file;
				if (!note || !isNote(note) || !tr.docChanged) continue;
				// Programmatic reloads (e.g. sync) do not establish a local edit.
				if (!["delete", "input", "move", "undo", "redo"].some(kind => tr.isUserEvent(kind))) continue;
				this.edited.set(note, { at: Date.now(), doc: tr.newDoc });
				this.quietUntil = Math.max(this.quietUntil, Date.now() + SETTLE);
				if (tr.isUserEvent("delete.cut")) {
					tr.changes.iterChanges((from, to) => {
						if (to > from) this.protectCut(note, tr.startState.doc.sliceString(from, to));
					});
				}
			}
		}));

		// Native fallback for special editors (e.g. table selections). Never
		// intercept the operation or inspect the system clipboard.
		const onCut = (event: ClipboardEvent) => {
			const view = workspace.getActiveViewOfType(MarkdownView);
			if (view?.file && view.containerEl.contains(event.target as Node)) {
				this.protectCut(view.file, view.editor.getSelection());
			}
		};
		const documents = new Set<Document>();
		const listen = (doc: Document) => {
			if (documents.has(doc)) return;
			doc.addEventListener("cut", onCut, true);
			documents.add(doc);
		};
		const unlisten = (doc: Document) => {
			doc.removeEventListener("cut", onCut, true);
			documents.delete(doc);
		};
		listen(document);
		this.registerEvent(workspace.on("window-open", (_, win) => listen(win.document)));
		this.registerEvent(workspace.on("window-close", (_, win) => unlisten(win.document)));
		this.register(() => documents.forEach(unlisten));

		// "changed" can still expose the previous index. Only diff after "resolve".
		this.registerEvent(metadataCache.on("changed", (file, data) => {
			if (!this.ready || !isNote(file)) return;
			if (this.cuts.has(file) && workspace.getLeavesOfType("markdown").some(({view}) =>
				view instanceof MarkdownView && view.file === file && view.editor.getValue() !== data
			)) return; // A save from before the cut finished indexing late.
			const edit = this.edited.get(file);
			const local = !!edit && Date.now() - edit.at < 10_000 && edit.doc.toString() === data.replace(/\r\n/g, "\n");
			this.changed.set(file, local);
			if (local) this.edited.delete(file);
		}));
		this.registerEvent(metadataCache.on("resolve", file => {
			if (this.ready && isNote(file)) this.reconcile(file);
		}));
		this.registerEvent(metadataCache.on("resolved", () => this.persist()));
		this.registerEvent(vault.on("modify", file => {
			if (isNote(file)) this.quietUntil = Math.max(this.quietUntil, Date.now() + SETTLE);
			else {
				this.cancel(file.path);
				this.persist();
			}
		}));
		this.registerEvent(vault.on("delete", file => {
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
			workspace.iterateAllLeaves(({view}) => listen(view.containerEl.ownerDocument));
			this.start();
		});
	}

	private start(): void {
		const { vault } = this.app;
		// Local to this vault AND this computer, never a synced plugin data file.
		let saved: Saved | null = null;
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

	onunload(): void {
		this.persist();
		this.ready = false;
		for (const job of this.pending.values()) window.clearTimeout(job.timer);
		this.pending.clear();
		this.changed.clear();
	}

	private persist(): void {
		if (!this.ready || !this.dirty) return;
		const data: Saved = {
			revision: ++this.revision,
			notes: Array.from(this.notes),
			pending: Array.from(this.pending.values(), ({path, stamp, source, due}) => ({path, stamp, source, due})),
		};
		try {
			this.app.saveLocalStorage(STORAGE_KEY, data);
			// Obsidian can silently ignore a write when local storage is full.
			if (this.app.loadLocalStorage(STORAGE_KEY)?.revision !== this.revision) {
				throw new Error("Local storage write did not persist");
			}
			this.dirty = false;
		} catch (error) {
			// Never reuse an outdated pre-cut snapshot after restart.
			this.app.saveLocalStorage(STORAGE_KEY, null);
			if (!this.storageWarning) new Notice("无法保存附件清理记录，重启后可能无法接续检查。");
			this.storageWarning = true;
			console.warn("[attachment-auto-cleanup] Cannot save local state", error);
		}
	}

	private showPending(): void {
		const modal = new Modal(this.app);
		modal.setTitle("待清理附件");
		const render = () => {
			modal.contentEl.empty();
			if (!this.pending.size) {
				modal.contentEl.createEl("p", {text: "目前没有待清理的附件。"});
				return;
			}
			modal.contentEl.createEl("p", {text: "到时间后会再次检查全库引用。选择“保留”可取消本次清理。"});
			const jobs = Array.from(this.pending.values()).sort((a,b) => a.due - b.due);
			for (const job of jobs) {
				const date = new Date(Math.max(this.quietUntil, job.due)).toLocaleString();
				new Setting(modal.contentEl).setName(job.path).setDesc(`来自 ${job.source} · 预计 ${date} 复查`)
					.addButton(button => button.setButtonText("保留").onClick(() => {
						if (this.pending.get(job.path) === job) this.cancel(job.path);
						this.persist();
						render();
					}));
			}
		};
		render();
		modal.open();
	}

	private protectCut(note: TFile, removed: string): void {
		const previous = this.notes.get(note.path);
		// A selection can mix literal '%' signs and URL-encoded Markdown links.
		const decoded = removed.replace(/(?:%[0-9a-f]{2})+/gi, group => {
			try { return decodeURIComponent(group); } catch { return group; }
		});
		const text = (removed + "\n" + decoded).normalize().toLowerCase();
		const protectedPaths = this.cuts.get(note) ?? new Set<string>();
		const paths = previous?.refs.map(([path]) => path) ?? [];
		// A single cut may be reported by both the native event and CodeMirror.
		// Include already protected paths so a duplicate never disarms unrelated links.
		const matches = [...paths, ...protectedPaths, ...this.pending.keys()]
			.filter(path => text.includes(path.split("/").pop()!.normalize().toLowerCase()));
		// Ambiguous/partial selections: prefer keeping an extra file to losing one.
		for (const path of matches.length ? matches : paths) {
			protectedPaths.add(path);
			this.cancel(path);
		}
		this.cuts.set(note, protectedPaths);
		this.changed.delete(note); // Discard any pre-cut save still awaiting resolve.
		// Also disarm the stored comparison in case the app exits before indexing.
		if (previous) previous.refs = previous.refs.filter(([path]) => !protectedPaths.has(path));
		this.dirty = true;
		this.persist();
	}

	private reconcile(note: TFile): void {
		const { metadataCache, vault } = this.app;
		const outgoing = metadataCache.resolvedLinks[note.path];
		if (!outgoing || vault.getAbstractFileByPath(note.path) !== note) return;
		const local = this.changed.get(note);
		const changed = this.changed.delete(note);
		const first = !this.seen.has(note);
		this.seen.add(note);
		if (!changed && this.cuts.has(note)) return;
		const previous = this.notes.get(note.path);
		const refs: Reference[] = [];
		for (const [path, count] of Object.entries(outgoing)) {
			if (count <= 0 || !watched(path)) continue;
			this.cancel(path);
			const file = vault.getAbstractFileByPath(path);
			if (file instanceof TFile) refs.push([path, stamp(file)]);
		}
		if (changed) this.cuts.delete(note);
		const version = stamp(note);
		// Re-resolving links alone (e.g. a folder rename) is not a deletion.
		// On startup require a changed note AND a previously known reference.
		if (previous && (changed || (first && previous.stamp !== version))) {
			const due = Date.now() + (changed && local ? LOCAL_DELAY : SYNC_DELAY);
			for (const [path, fingerprint] of previous.refs) {
				if (outgoing[path] > 0 || this.referenced(path)) continue;
				this.schedule({path, stamp: fingerprint, source: note.path, due});
			}
		}
		if (refs.length) this.notes.set(note.path, { stamp: version, refs });
		else this.notes.delete(note.path);
		if (refs.length || previous) this.dirty = true;
	}

	private referenced(path: string): boolean {
		return Object.values(this.app.metadataCache.resolvedLinks).some(links => links?.[path] > 0);
	}

	private forget(path: string): void {
		if (this.notes.delete(path)) this.dirty = true;
		this.cancel(path);
		for (const job of this.pending.values()) {
			if (job.source === path) this.cancel(job.path);
		}
		this.persist();
	}

	private cancel(path: string): void {
		const job = this.pending.get(path);
		if (!job) return;
		window.clearTimeout(job.timer);
		this.pending.delete(path);
		this.dirty = true;
	}

	private schedule(item: Candidate): void {
		const { vault } = this.app;
		const file = vault.getAbstractFileByPath(item.path);
		if (!(file instanceof TFile) || !watched(item.path) || stamp(file) !== item.stamp) return;
		if (!isNote(vault.getAbstractFileByPath(item.source))) return;
		this.cancel(item.path);
		const job: Pending = { ...item, file, timer: 0 };
		this.pending.set(item.path, job);
		this.dirty = true;
		this.arm(job);
	}

	private arm(job: Pending): void {
		const delay = Math.max(job.due, this.quietUntil) - Date.now();
		job.timer = window.setTimeout(() => void this.finish(job), Math.max(0, delay));
	}

	private async finish(job: Pending): Promise<void> {
		if (!this.ready || this.pending.get(job.path) !== job) return;
		const { vault, metadataCache, fileManager } = this.app;
		// Do not make a deletion decision while a paste/save is still being indexed.
		const cache = metadataCache as typeof metadataCache & { isCacheClean?: () => boolean };
		if (this.changed.size || cache.isCacheClean?.() === false ||
			vault.getMarkdownFiles().some(note => !metadataCache.resolvedLinks[note.path])) {
			// A permanently incomplete index must not cause an endless retry loop.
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
		if (job.file !== vault.getAbstractFileByPath(job.path) || job.file.path !== job.path ||
			stamp(job.file) !== job.stamp || !watched(job.path) ||
			!isNote(vault.getAbstractFileByPath(job.source)) || this.referenced(job.path)) return;
		try {
			if (await fileManager.trashFile(job.file)) {
				new Notice(`已自动清理未引用的附件：${job.file.name}`, 4000);
			}
		} catch (error) {
			console.error("[attachment-auto-cleanup] Could not remove attachment", error);
			new Notice(`附件清理失败：${job.file.name}`);
		}
	}
}
