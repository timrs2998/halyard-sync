/**
 * A custom Emscripten filesystem backend bridging Obsidian's `DataAdapter`
 * (via the same `DataAdapterLike` structural interface `fs-adapter.ts`
 * already defines — reused here, not reinvented) into whatever compiled
 * libgit2-WASM ends up using for its filesystem calls.
 *
 * ---------------------------------------------------------------------------
 * READ THIS FIRST: the sync/async mismatch this file exists to solve
 * ---------------------------------------------------------------------------
 *
 * `fs-adapter.ts`'s `ObsidianFs` wraps `DataAdapter` 1:1 against an
 * `fs.promises`-shaped API, where every call is already async.
 *
 * A compiled libgit2 has no such luxury. Its C entry points
 * (`git_odb_read`, `git_index_add_bypath`, `p_open`/`p_read` in libgit2's
 * own `posix.h` abstraction, ...) are synchronous, and Emscripten's classic
 * FS layer (`FS.mount(backend, opts, mountpoint)`) calls a custom backend's
 * `node_ops`/`stream_ops` *synchronously from WASM* — there is no `await` in
 * a `stream_ops.read()` implementation (confirmed against Emscripten's
 * shipped backends: MEMFS's and IDBFS's `node_ops`/`stream_ops` are plain
 * synchronous functions; IDBFS's actual IndexedDB I/O only happens in the
 * separate, explicitly-invoked `syncfs(mount, populate, callback)` entry
 * point, not per-file-op — see
 * https://github.com/emscripten-core/emscripten/blob/main/src/lib/libidbfs.js).
 * `DataAdapter.readBinary`/`writeBinary`/`list`/`stat` are all
 * `Promise`-returning; there is no synchronous variant on mobile
 * (Capacitor's `DataAdapter` implementation goes through an async bridge to
 * native code same as everywhere else in Obsidian mobile).
 *
 * Two ways to reconcile that, both real options, with a concrete
 * recommendation:
 *
 * 1. **Asyncify every FS op** (`EM_ASYNC_JS`/`Asyncify.handleSleep`, see
 *    `native/README.md` and `build/BUILD.md`) so each `stream_ops.read()` can
 *    itself `await` a `DataAdapter` call. Rejected: Asyncify documents that
 *    "it is not safe to start an async operation while another is already
 *    running" (https://emscripten.org/docs/porting/asyncify.html), and
 *    libgit2's internals — tree walks, the ODB, the index — issue many FS
 *    calls in tight sequences TS does not control. Making each individually
 *    async reintroduces exactly that reentrancy hazard, buying true lazy
 *    streaming that this plugin does not need.
 * 2. **Mirror the whole repo into memory, synchronously-backed, and
 *    explicitly sync it to `DataAdapter` before/after libgit2 runs** — the
 *    same shape as Emscripten's own IDBFS (`MEMFS` node backing +
 *    `syncfs(populate)`/`syncfs(!populate)` as the only async boundary).
 *    This is what `VaultMirror` below implements. It costs the whole working
 *    tree resident in memory during a sync — consistent with constraints this
 *    plugin already accepts, since shallow (`depth: 1`) clones and
 *    whole-buffered `requestUrl` responses already cap pack sizes by device
 *    memory.
 *
 * **Recommendation: option 2.** It is what `VaultMirror` is built for. If a
 * future engineer with real profiling data finds full-mirror too expensive
 * for large vaults, option 1 (Asyncify, scoped to *only* the FS layer, not
 * the whole library) is the fallback to revisit — but do that with real
 * numbers, not speculatively.
 *
 * ---------------------------------------------------------------------------
 * What's real vs scaffolded in this file
 * ---------------------------------------------------------------------------
 *
 * `VaultMirror` (the in-memory tree + its manipulation methods + the
 * `DataAdapterLike` hydrate/flush pair) is plain TypeScript with no
 * Emscripten/WASM dependency at all — it is fully unit-tested in
 * `tests/libgit2/fs-backend.test.ts` against the same `MockAdapter` helper
 * `fs-adapter.test.ts` uses.
 *
 * `describeClassicFsBackend` at the bottom documents (as a plain object
 * literal, not executable against anything) the shape Emscripten's classic
 * `FS.mount()` custom-backend mechanism needs (`node_ops`/`stream_ops`,
 * confirmed against `src/lib/libmemfs.js` and `src/lib/libidbfs.js` in the
 * emscripten-core/emscripten source, since Emscripten's own prose docs at
 * https://emscripten.org/docs/api_reference/Filesystem-API.html describe
 * only the *built-in* backends' usage, not the node_ops/stream_ops contract
 * a custom one must implement). This function's actual bodies here are thin
 * wrappers that just call into `VaultMirror`'s already-tested methods —
 * the wrapper glue itself is NOT executable without a compiled Emscripten
 * runtime present (it needs `FS.ErrnoError`, `FS.createNode`, and friends,
 * none of which exist outside that runtime), so it is written but not
 * covered by any test that would prove it wires up correctly end to end.
 * Treat it as "shaped correctly per Emscripten's documented backend
 * contract," not "verified against a real Emscripten FS instance."
 */

import type { AdapterStatLike, DataAdapterLike } from "../fs-adapter";
import { toAdapterPath } from "../fs-adapter";

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/**
 * Symbolic (string) error codes, deliberately mirroring `fs-adapter.ts`'s
 * `FsError` convention rather than Emscripten's actual runtime errno
 * integers. Emscripten's musl-derived `ERRNO_CODES` table assigns numbers
 * that do NOT match POSIX/glibc's familiar values (e.g. its `ENOENT` is not
 * 2) and that table only exists inside a built module (`Module.ERRNO_CODES`
 * / `FS.ErrnoError`), so hardcoding integers here would bake in numbers
 * nothing can check at authoring time. The classic FS wrapper at the bottom
 * of this file translates the symbolic codes below into a real
 * `FS.ErrnoError(Module.ERRNO_CODES[code])` against the live runtime.
 */
export type VaultMirrorErrorCode =
	| "ENOENT"
	| "EEXIST"
	| "ENOTDIR"
	| "EISDIR"
	| "ENOTEMPTY"
	| "ENOSYS"
	| "EIO";

/**
 * The errno codes the classic-FS *backend wiring* needs beyond what
 * `VaultMirror` itself ever throws — currently just `EINVAL`, needed by
 * `describeClassicFsBackend`'s `node_ops.readlink` (see its own comment for
 * why: a real bug found while testing this against the compiled module,
 * where libgit2's own path resolution speculatively calls `readlink()` on
 * existing non-symlink paths and expects EINVAL, not VaultMirror's blanket
 * ENOSYS-for-all-symlink-ops answer).
 */
export type FsBackendErrnoCode = VaultMirrorErrorCode | "EINVAL";

export class VaultMirrorError extends Error {
	constructor(
		readonly code: VaultMirrorErrorCode,
		readonly syscall: string,
		readonly path: string
	) {
		super(`${code}: ${syscall} '${path}'`);
		this.name = "VaultMirrorError";
	}
}

// ---------------------------------------------------------------------------
// In-memory tree
// ---------------------------------------------------------------------------

interface FileEntry {
	kind: "file";
	data: Uint8Array;
	mtimeMs: number;
	ctimeMs: number;
	/** Written since the last `flush()`; `flush()` only touches these. */
	dirty: boolean;
}

interface DirEntry {
	kind: "dir";
}

type Entry = FileEntry | DirEntry;

export interface VaultMirrorStat {
	path: string;
	isDirectory: boolean;
	size: number;
	mtimeMs: number;
	ctimeMs: number;
}

/**
 * How many adapter round-trips `hydrateDir`/`flush` do before yielding to
 * the browser's event loop (a real macrotask, via `setTimeout`, not just a
 * microtask — `await`ing an already-resolved promise doesn't reliably give
 * the renderer a chance to repaint/handle input, since microtasks all drain
 * before the message loop moves on). This is a UI-responsiveness measure,
 * not a throughput one: a large vault's full hydrate-then-flush cycle
 * (`GitEngine`'s doc comment on why that happens every sync) is many
 * sequential adapter round-trips with nothing else in this codebase
 * interrupting them, which is exactly the shape that can make Obsidian feel
 * frozen for the walk's duration even though every individual step is
 * cheap. The exact number isn't critical — small enough that "many seconds
 * without a yield" can't happen.
 */
const YIELD_EVERY = 200;

/** How many adapter `stat` calls `refresh()` and `flush()` keep in flight. */
const STAT_BATCH = 16;

function maybeYield(counter: { n: number }): Promise<void> {
	counter.n += 1;
	if (counter.n % YIELD_EVERY !== 0) return Promise.resolve();
	return new Promise((resolve) => window.setTimeout(resolve, 0));
}

function parentOf(p: string): string {
	const idx = p.lastIndexOf("/");
	return idx === -1 ? "" : p.slice(0, idx);
}

/**
 * A synchronous, in-memory mirror of some subtree of the vault, keyed by the
 * same normalized path convention as `fs-adapter.ts`'s `toAdapterPath`
 * (`""` is the root here rather than `"/"`, matching `DataAdapter`'s own
 * "root has no leading slash" convention — see `hydrateAll`'s use of
 * `toAdapterPath` below, which maps `"/"` to `"/"`; this class strips that
 * down to `""` internally so child-path prefixing (`${dir}/${name}`) doesn't
 * need root-vs-non-root special casing at every call site).
 *
 * Every method here is synchronous and touches only the in-memory `entries`
 * map — this is deliberate (see the file header): these are the methods a
 * compiled Emscripten backend's `node_ops`/`stream_ops` would call directly,
 * with no `await` anywhere in that path. Getting data in and out of
 * `DataAdapter` is exclusively `hydrate*`/`flush`'s job.
 */
export class VaultMirror {
	private readonly entries = new Map<string, Entry>();

	constructor() {
		this.entries.set("", { kind: "dir" });
	}

	private normalize(path: string): string {
		const p = toAdapterPath(path);
		return p === "/" ? "" : p;
	}

	private requireDir(path: string, syscall: string): void {
		const entry = this.entries.get(path);
		if (entry === undefined) throw new VaultMirrorError("ENOENT", syscall, path);
		if (entry.kind !== "dir") throw new VaultMirrorError("ENOTDIR", syscall, path);
	}

	// -- reads ----------------------------------------------------------

	has(path: string): boolean {
		return this.entries.has(this.normalize(path));
	}

	stat(path: string): VaultMirrorStat {
		const p = this.normalize(path);
		const entry = this.entries.get(p);
		if (entry === undefined) throw new VaultMirrorError("ENOENT", "stat", path);
		if (entry.kind === "dir") {
			return { path: p, isDirectory: true, size: 0, mtimeMs: 0, ctimeMs: 0 };
		}
		return {
			path: p,
			isDirectory: false,
			size: entry.data.byteLength,
			mtimeMs: entry.mtimeMs,
			ctimeMs: entry.ctimeMs,
		};
	}

	readdir(path: string): string[] {
		const p = this.normalize(path);
		this.requireDir(p, "scandir");
		const prefix = p === "" ? "" : `${p}/`;
		const names: string[] = [];
		for (const key of this.entries.keys()) {
			if (key === p || key === "") continue;
			if (!key.startsWith(prefix)) continue;
			const rest = key.slice(prefix.length);
			if (rest.includes("/")) continue; // not a direct child
			names.push(rest);
		}
		return names;
	}

	readFile(path: string): Uint8Array {
		const p = this.normalize(path);
		const entry = this.entries.get(p);
		if (entry === undefined) throw new VaultMirrorError("ENOENT", "open", path);
		if (entry.kind === "dir") throw new VaultMirrorError("EISDIR", "read", path);
		return entry.data;
	}

	// -- writes -----------------------------------------------------------

	/** Marks the written file dirty so `flush()` persists it. Creates parent
	 * directories implicitly (mirrors `ObsidianFs.writeFile`'s
	 * mkdir-and-retry behavior in `fs-adapter.ts`, minus the real adapter
	 * round-trip since this is all in-memory). */
	writeFile(path: string, data: Uint8Array, now = Date.now()): void {
		const p = this.normalize(path);
		const existing = this.entries.get(p);
		if (existing?.kind === "dir") throw new VaultMirrorError("EISDIR", "write", path);
		this.ensureParents(p);
		const copy = new Uint8Array(data.byteLength);
		copy.set(data);
		this.entries.set(p, {
			kind: "file",
			data: copy,
			mtimeMs: now,
			ctimeMs: existing?.kind === "file" ? existing.ctimeMs : now,
			dirty: true,
		});
	}

	private ensureParents(path: string): void {
		const parent = parentOf(path);
		if (parent === "" || this.entries.has(parent)) return;
		this.ensureParents(parent);
		this.addDir(parent);
	}

	/** Records a directory the mirror did not have. One removed earlier in
	 * the same operation is still on the adapter, so it is not new. */
	private addDir(path: string): void {
		this.entries.set(path, { kind: "dir" });
		if (!this.removedDirs.delete(path)) this.newDirs.add(path);
	}

	mkdir(path: string): void {
		const p = this.normalize(path);
		const existing = this.entries.get(p);
		if (existing !== undefined) {
			if (existing.kind === "dir") return; // tolerate, same as ObsidianFs.mkdir
			throw new VaultMirrorError("EEXIST", "mkdir", path);
		}
		this.ensureParents(p);
		this.addDir(p);
	}

	unlink(path: string): void {
		const p = this.normalize(path);
		const entry = this.entries.get(p);
		if (entry === undefined) throw new VaultMirrorError("ENOENT", "unlink", path);
		if (entry.kind === "dir") throw new VaultMirrorError("EISDIR", "unlink", path);
		this.entries.delete(p);
		// A file the adapter never had (a libgit2 temp or lock file) needs no
		// removal there.
		if (this.baselines.has(p)) this.deletions.add(p);
	}

	rmdir(path: string): void {
		const p = this.normalize(path);
		this.requireDir(p, "rmdir");
		if (this.readdir(p).length > 0) {
			throw new VaultMirrorError("ENOTEMPTY", "rmdir", path);
		}
		this.entries.delete(p);
		// A directory created since the last flush never reached the adapter.
		if (!this.newDirs.delete(p)) this.removedDirs.add(p);
	}

	rename(oldPath: string, newPath: string): void {
		const from = this.normalize(oldPath);
		const to = this.normalize(newPath);
		const entry = this.entries.get(from);
		if (entry === undefined) throw new VaultMirrorError("ENOENT", "rename", oldPath);
		this.ensureParents(to);
		this.entries.delete(from);
		this.entries.set(to, entry.kind === "file" ? { ...entry, dirty: true } : entry);
		if (entry.kind === "file" && this.baselines.has(from)) this.deletions.add(from);
		else if (!this.removedDirs.delete(to)) this.newDirs.add(to);
	}

	// Symlinks are unsupported vault-wide (same policy as fs-adapter.ts:
	// DataAdapter has no symlink surface and mobile filesystems don't
	// expose them either).
	symlink(_target: string, path: string): never {
		throw new VaultMirrorError("ENOSYS", "symlink", path);
	}
	readlink(path: string): never {
		throw new VaultMirrorError("ENOSYS", "readlink", path);
	}

	// -- DataAdapter bridge (the only async surface in this class) --------

	/** Paths deleted/renamed-away since the last `flush()`, so `flush()`
	 * knows to remove them from the adapter too (a plain overwrite pass
	 * over `entries` would never observe a deletion). */
	private readonly deletions = new Set<string>();

	/**
	 * The adapter's stat for each file at the moment this mirror last read it
	 * from, or wrote it to, the adapter. Two uses: `refresh()` skips re-reading
	 * a file whose stat still matches, and `flush()` refuses to overwrite or
	 * delete a vault file whose stat no longer matches, because that means
	 * someone edited it after the mirror read it.
	 */
	private readonly baselines = new Map<string, AdapterBaseline>();

	/** Directories created in the mirror since the last flush, which the
	 * flush must create on the adapter even when nothing is written into
	 * them (see `flush()`). */
	private readonly newDirs = new Set<string>();

	/** Directories read from the adapter and removed in the mirror since the
	 * last flush. The flush removes them from the adapter if they are still
	 * empty there. Leaving them behind would keep a folder whose name differs
	 * only in case from its replacement (which a case-insensitive filesystem
	 * would then write into), and block writing a file at the same path. */
	private readonly removedDirs = new Set<string>();

	/** Whether the adapter's filesystem ignores letter case; see
	 * `isCaseInsensitive()`. Unknown until a probe has succeeded. */
	private caseInsensitive: boolean | undefined;

	/** Vault paths (outside `.git/`) the most recent `flush()` wrote or
	 * removed on the adapter, including one that failed part-way on an I/O
	 * error. */
	private flushTouched = new Set<string>();

	/** See `flushTouched`. */
	lastFlushTouched(): ReadonlySet<string> {
		return this.flushTouched;
	}

	/**
	 * Discards every in-memory entry (back to just the empty root). Calling it
	 * with unflushed dirty entries silently drops them. `GitEngine` uses
	 * `refresh()` instead, which has the same effect without re-reading
	 * unchanged files.
	 */
	reset(): void {
		this.entries.clear();
		this.entries.set("", { kind: "dir" });
		this.deletions.clear();
		this.baselines.clear();
		this.newDirs.clear();
		this.removedDirs.clear();
	}

	/**
	 * Recursively read `subtree` (default: the whole vault) out of
	 * `adapter` into memory, overwriting whatever the mirror holds for those
	 * paths. Additive: a path the mirror holds that the adapter no longer has
	 * stays. See the file header for why this is eager rather than
	 * lazy/read-through.
	 */
	async hydrateAll(adapter: DataAdapterLike, subtree = ""): Promise<void> {
		await this.load(adapter, this.normalize(subtree), false);
	}

	/**
	 * Bring `subtree` (default: the whole vault) up to date with `adapter`,
	 * re-reading only files whose stat changed: the incremental equivalent of
	 * `reset()` + `hydrateAll()`, and it leaves the same state.
	 *
	 * - Every file is `stat`ed on the adapter, so an edit that bypassed
	 *   Obsidian (another app, a sync tool) is still seen.
	 * - A clean file is kept only when its size, mtime and ctime all match
	 *   the stat it was read with, and that mtime was already old when it
	 *   was read. A file modified within `RACY_WINDOW_MS` of being read could
	 *   be edited again inside the same mtime tick, at the same size, and
	 *   look unchanged; such files are always re-read. This is git's own
	 *   "racy clean" rule.
	 * - Unflushed work is thrown away, as `reset()` did: dirty entries are
	 *   re-read or dropped and pending deletions are forgotten. Callers rely
	 *   on this to discard a git operation that failed before its flush.
	 * - Paths the adapter no longer has are dropped.
	 */
	async refresh(adapter: DataAdapterLike, subtree = ""): Promise<RefreshResult> {
		return this.load(adapter, this.normalize(subtree), true);
	}

	private async load(adapter: DataAdapterLike, root: string, refresh: boolean): Promise<RefreshResult> {
		// Drop unflushed work before the first await, so a refresh that fails
		// part-way (a locked file, a bridge error) cannot leave a refused git
		// operation's writes or deletions behind for a later flush to persist.
		if (refresh) this.dropUnflushed(root);
		const counter = { n: 0 };
		const seen = new Set<string>([root]);
		const files: string[] = [];
		const walk = async (dir: string): Promise<void> => {
			if (this.entries.get(dir)?.kind !== "dir") this.entries.set(dir, { kind: "dir" });
			this.newDirs.delete(dir);
			this.removedDirs.delete(dir);
			seen.add(dir);
			const listing = await adapter.list(dir === "" ? "/" : dir);
			for (const folder of listing.folders) await walk(this.normalize(folder));
			for (const file of listing.files) files.push(this.normalize(file));
		};
		await walk(root);

		const result: RefreshResult = { read: 0, kept: 0, removed: 0 };
		// Stats go out a few at a time: each is a bridge round trip on mobile.
		for (let i = 0; i < files.length; i += STAT_BATCH) {
			const batch = files.slice(i, i + STAT_BATCH);
			// Taken before the stats, so "old enough to trust" errs towards
			// re-reading.
			const statTakenAt = Date.now();
			const stats = await Promise.all(batch.map((f) => adapter.stat(f === "" ? "/" : f)));
			for (let j = 0; j < batch.length; j++) {
				const path = batch[j];
				const st = stats[j];
				if (st !== null && st.type !== "file") continue;
				seen.add(path);
				if (refresh && this.isUnchanged(path, st)) {
					result.kept++;
					continue;
				}
				// The stat was taken first, so an edit landing between the stat
				// and the read leaves the baseline older than the content.
				// `flush()` then sees a mismatch and refuses to overwrite: the
				// safe direction.
				let buf: ArrayBuffer;
				try {
					buf = await adapter.readBinary(path === "" ? "/" : path);
				} catch (err) {
					// Listed but gone by the time it was read: treat as absent.
					if (st === null || !(await adapter.exists(path))) {
						seen.delete(path);
						continue;
					}
					throw err;
				}
				const data = new Uint8Array(buf);
				this.entries.set(path, {
					kind: "file",
					data,
					mtimeMs: st?.mtime ?? 0,
					ctimeMs: st?.ctime ?? 0,
					dirty: false,
				});
				this.baselines.set(path, baselineFrom(st, data, statTakenAt));
				result.read++;
				await maybeYield(counter);
			}
			await maybeYield(counter);
		}

		if (!refresh) return result;
		for (const path of [...this.entries.keys()]) {
			if (path === "" || seen.has(path) || !isWithin(path, root)) continue;
			this.entries.delete(path);
			result.removed++;
		}
		for (const path of [...this.baselines.keys()]) {
			if (isWithin(path, root) && this.entries.get(path)?.kind !== "file") this.baselines.delete(path);
		}
		return result;
	}

	/** Forgets every unflushed write and deletion within `root`. A dropped
	 * entry that still exists on the adapter is read again by `load()`. */
	private dropUnflushed(root: string): void {
		for (const d of [...this.deletions]) {
			if (isWithin(d, root)) this.deletions.delete(d);
		}
		for (const d of [...this.newDirs]) {
			if (isWithin(d, root)) this.newDirs.delete(d);
		}
		for (const d of [...this.removedDirs]) {
			if (isWithin(d, root)) this.removedDirs.delete(d);
		}
		for (const [path, entry] of [...this.entries]) {
			if (entry.kind === "file" && entry.dirty && isWithin(path, root)) this.entries.delete(path);
		}
	}

	private isUnchanged(path: string, st: AdapterStatLike | null): boolean {
		const entry = this.entries.get(path);
		const base = this.baselines.get(path);
		return entry?.kind === "file" &&
			!entry.dirty &&
			st !== null &&
			base !== undefined &&
			base.trusted &&
			sameStat(base, st);
	}

	/** Read a single file out of `adapter` into memory (not marked dirty:
	 * this reflects what's already persisted). */
	async hydrateFile(adapter: DataAdapterLike, path: string): Promise<void> {
		const p = this.normalize(path);
		const adapterPath = p === "" ? "/" : p;
		const statTakenAt = Date.now();
		const st = await adapter.stat(adapterPath);
		const data = new Uint8Array(await adapter.readBinary(adapterPath));
		this.entries.set(p, {
			kind: "file",
			data,
			mtimeMs: st?.mtime ?? 0,
			ctimeMs: st?.ctime ?? 0,
			dirty: false,
		});
		this.baselines.set(p, baselineFrom(st, data, statTakenAt));
	}

	/**
	 * Write every dirty file back to `adapter` and remove every path deleted
	 * since the last flush, then clear both tracking sets. This is the
	 * "persist" half of the IDBFS-style `syncfs(populate=false, ...)`
	 * analogue: call it after a libgit2 operation that may have written to
	 * the working tree or `.git/` (checkout, commit, merge, fetch) and
	 * before control returns to code that might read the vault through
	 * Obsidian's normal (non-git) APIs.
	 *
	 * Before writing anything, every vault file (outside `.git/`) about to be
	 * overwritten or deleted is checked against the adapter. If one changed
	 * since the mirror read it, nothing is written and
	 * `VaultMirrorExternalChangeError` is thrown: the git operation was
	 * computed from content that is no longer current, and carrying it out
	 * would destroy the newer edit. The caller decides what to discard.
	 *
	 * The check is deliberately not repeated before each write. A refusal
	 * part-way would leave the working tree half-updated, and callers that
	 * react to a refusal (re-committing the edit, re-cloning) would then
	 * mistake the half-written files for the user's work. The window left
	 * open is the flush itself, usually milliseconds.
	 *
	 * Writes go out in an order that keeps an I/O failure part-way
	 * recoverable: objects, then the working tree, then the index, then refs
	 * and the rest of `.git`. Until the last phase HEAD has not moved, so
	 * working-tree files already written look like local edits identical to
	 * the incoming ones, which the next sync commits and merges cleanly.
	 */
	async flush(adapter: DataAdapterLike): Promise<void> {
		this.flushTouched = new Set();
		const collisions = await this.findCaseCollisions(adapter);
		if (collisions.groups.length > 0) {
			throw new VaultMirrorCaseCollisionError(collisions.groups, collisions.leftoverFolders);
		}
		const changed = await this.findExternalChanges(adapter, this.guardedTargets());
		if (changed.length > 0) throw new VaultMirrorExternalChangeError(changed);

		const yieldCounter = { n: 0 };
		for (const phase of [FlushPhase.Objects, FlushPhase.WorkingTree, FlushPhase.Index, FlushPhase.Rest]) {
			// Deletions before writes, so a case-only rename on a
			// case-insensitive filesystem removes the old name before writing
			// the new one.
			for (const path of [...this.deletions]) {
				if (flushPhaseOf(path) !== phase) continue;
				if (phase === FlushPhase.WorkingTree) this.flushTouched.add(path);
				try {
					await adapter.remove(path === "" ? "/" : path);
				} catch (err) {
					// Already gone is fine. A file that is still there would
					// come back as an untracked file on the next sync, or, on a
					// case-only rename, keep its old name when the new one is
					// written into it.
					if ((await adapter.stat(path))?.type === "file") {
						const hint = "If another app has it open, close it and sync again.";
						if (!(err instanceof Error)) throw err;
						err.message = `Couldn't remove "${path}" (${err.message}). ${hint}`;
						throw err;
					}
				}
				this.deletions.delete(path);
				this.baselines.delete(path);
				await maybeYield(yieldCounter);
			}
			// Then removed directories, deepest first, while they are empty.
			// Non-recursive, so a file someone added there since the mirror
			// read it keeps the folder in place.
			const removed = [...this.removedDirs].filter((d) => flushPhaseOf(d) === phase);
			removed.sort((a, b) => b.split("/").length - a.split("/").length);
			const leftBehind = new Map<string, string>();
			for (const path of removed) {
				try {
					if ((await adapter.stat(path))?.type === "folder") await adapter.rmdir(path, false);
				} catch {
					// Not empty: leave it.
					leftBehind.set(foldPath(path), path);
				}
				this.removedDirs.delete(path);
				await maybeYield(yieldCounter);
			}
			// New directories, INCLUDING ones with no files under them at all
			// (e.g. `git_repository_init` creates empty `.git/objects/info` and
			// `.git/objects/pack`). Flushing only ever created a directory as a
			// side effect of writing a file into it, so an empty one never
			// reached the adapter, and `git_odb_open` failed once the mirror
			// was re-read from the adapter ("failed to load object database in
			// '.../objects/'"). Only directories created since the last flush
			// are visited: every other mirrored directory was read from the
			// adapter, and checking each one costs a bridge round trip on every
			// sync. `adapter.mkdir` is recursive on all platforms, so iteration
			// order doesn't need to be parent-before-child.
			for (const path of [...this.newDirs]) {
				if (flushPhaseOf(path) !== phase) continue;
				if (this.entries.get(path)?.kind === "dir" && !(await adapter.exists(path))) {
					await adapter.mkdir(path);
				} else {
					// Someone put a file in the old-case folder after the
					// mirror read it, so it could not be removed, and the new
					// name resolves to it. Writing on would file everything
					// under the old name. HEAD has not moved yet.
					const old = leftBehind.get(foldPath(path));
					if (old !== undefined && old !== path) {
						throw new VaultMirrorCaseCollisionError([[old, path].sort()], [old], true);
					}
				}
				this.newDirs.delete(path);
				await maybeYield(yieldCounter);
			}
			for (const [path, entry] of this.entries) {
				if (entry.kind !== "file" || !entry.dirty || flushPhaseOf(path) !== phase) continue;
				if (phase === FlushPhase.WorkingTree) this.flushTouched.add(path);
				const adapterPath = path === "" ? "/" : path;
				const parent = parentOf(path);
				if (parent !== "" && !(await adapter.exists(parent))) {
					await adapter.mkdir(parent);
				}
				await adapter.writeBinary(adapterPath, entry.data.slice().buffer);
				entry.dirty = false;
				// Adopt the adapter's stat for what was just written, so the next
				// `refresh()` and `flush()` compare against the file as it is on
				// disk. Never trusted: someone could rewrite it within the same
				// mtime tick.
				const st = await adapter.stat(adapterPath);
				if (st !== null) {
					entry.mtimeMs = st.mtime;
					entry.ctimeMs = st.ctime;
				}
				this.baselines.set(path, baselineFrom(st, entry.data, null));
				await maybeYield(yieldCounter);
			}
		}
	}

	/** Vault files (outside `.git/`) the next flush would overwrite or delete. */
	private guardedTargets(): string[] {
		const targets: string[] = [];
		for (const [path, entry] of this.entries) {
			if (entry.kind === "file" && entry.dirty && !isGitInternal(path)) targets.push(path);
		}
		for (const path of this.deletions) {
			if (!isGitInternal(path)) targets.push(path);
		}
		return targets;
	}

	/**
	 * Groups of working-tree paths this flush would create that the adapter
	 * cannot keep apart, such as an incoming `foo.md` next to `Foo.md`, or an
	 * incoming `notes/` folder while `Notes/` still holds a file. Git keeps
	 * them apart, but a case-insensitive filesystem (Windows, macOS, iOS, most
	 * Android shared storage) would write both to one file or folder, and the
	 * next sync would commit that as a change.
	 *
	 * Only paths created since the last flush are checked: the adapter
	 * cannot have listed two names that are one file. Makes no adapter calls
	 * unless such a pair exists.
	 */
	private async findCaseCollisions(adapter: DataAdapterLike): Promise<{ groups: string[][]; leftoverFolders: string[] }> {
		const created = new Set<string>();
		for (const [path, entry] of this.entries) {
			if (isGitInternal(path)) continue;
			if (entry.kind === "file" ? entry.dirty && !this.baselines.has(path) : this.newDirs.has(path)) {
				created.add(path);
			}
		}
		if (created.size === 0) return { groups: [], leftoverFolders: [] };
		const createdFolds = new Set([...created].map(foldPath));
		const groups = new Map<string, string[]>();
		for (const path of this.entries.keys()) {
			if (path === "" || isGitInternal(path)) continue;
			const key = foldPath(path);
			if (!createdFolds.has(key)) continue;
			const group = groups.get(key);
			if (group === undefined) groups.set(key, [path]);
			else group.push(path);
		}

		const collisions: string[][] = [];
		const leftoverFolders: string[] = [];
		for (const group of groups.values()) {
			if (group.length < 2) continue;
			const known = group.find((p) => !created.has(p));
			if (known !== undefined) {
				// The adapter already has one of them: it collides if a new
				// name already resolves to that same file or folder.
				const st = await adapter.stat(known);
				for (const p of group) {
					if (p === known) continue;
					const other = await adapter.stat(p);
					if (st !== null && other !== null && sameEntry(st, other)) {
						collisions.push(group.sort());
						if (this.entries.get(known)?.kind === "dir") leftoverFolders.push(known);
						break;
					}
				}
			} else if (new Set(group.map((p) => p.toLowerCase())).size < group.length &&
				(await this.isCaseInsensitive(adapter))) {
				collisions.push(group.sort());
			}
		}
		return { groups: collisions, leftoverFolders };
	}

	/**
	 * Probes the adapter with a known working-tree path in the opposite case.
	 * Folders come first, since they rarely change between the two stats.
	 * Only plain ASCII names are used: full Unicode case mapping (`ß` to `SS`)
	 * is not how filesystems fold names. `.git` is skipped because it can sit
	 * in a case-sensitive directory inside a case-insensitive vault (WSL).
	 * Only a positive answer is cached; a negative one is cheap to repeat and
	 * is only ever asked for when two new names collide.
	 */
	private async isCaseInsensitive(adapter: DataAdapterLike): Promise<boolean> {
		if (this.caseInsensitive) return true;
		const folders: string[] = [];
		const files: string[] = [];
		for (const [path, entry] of this.entries) {
			if (path === "" || isGitInternal(path) || !/^[\x20-\x7e]*[A-Za-z][\x20-\x7e]*$/.test(path)) continue;
			if (entry.kind === "dir" && !this.newDirs.has(path)) folders.push(path);
			else if (entry.kind === "file" && this.baselines.has(path)) files.push(path);
		}
		for (const known of [...folders, ...files].slice(0, 3)) {
			const st = await adapter.stat(known);
			if (st === null) continue;
			const flipped = await adapter.stat(flipCase(known));
			if (flipped !== null && flipped.type === st.type) {
				this.caseInsensitive = true;
				return true;
			}
			return false;
		}
		return false;
	}

	/** The `targets` whose adapter file differs from what the mirror last
	 * read or wrote there. */
	private async findExternalChanges(adapter: DataAdapterLike, targets: string[]): Promise<string[]> {
		// On a case- or normalization-insensitive filesystem, a rename that
		// only changes case writes a path the adapter already reports under
		// the old name, which is deleted in the same flush. That file is the
		// one the mirror read, so its baseline is the one to compare with.
		const deletedByFold = new Map<string, string>();
		for (const d of this.deletions) deletedByFold.set(foldPath(d), d);

		const changed: string[] = [];
		for (let i = 0; i < targets.length; i += STAT_BATCH) {
			const batch = targets.slice(i, i + STAT_BATCH);
			const stats = await Promise.all(batch.map((p) => adapter.stat(p)));
			for (let j = 0; j < batch.length; j++) {
				const path = batch[j];
				const st = stats[j];
				// Nothing there to lose: the file is gone, or a folder now sits
				// at the path and the write itself will fail.
				if (st === null || st.type !== "file") continue;
				let base = this.baselines.get(path);
				if (base === undefined) {
					const alias = deletedByFold.get(foldPath(path));
					if (alias !== undefined && alias !== path) base = this.baselines.get(alias);
				}
				if (base === undefined || !sameStat(base, st)) {
					changed.push(path);
				} else if (!base.trusted) {
					// A same-size rewrite inside one mtime tick keeps the stat;
					// only the bytes can tell.
					const now = new Uint8Array(await adapter.readBinary(path));
					if (!bytesEqual(now, base.data)) changed.push(path);
				}
			}
		}
		return changed;
	}
}

/** The adapter state a mirror entry is based on; see `VaultMirror.baselines`. */
interface AdapterBaseline {
	mtime: number;
	ctime: number;
	size: number;
	/** The mtime was old enough at read time that a same-size edit could not
	 * hide behind it. See `RACY_WINDOW_MS`. */
	trusted: boolean;
	/** The bytes read or written, kept only while `trusted` is false so the
	 * flush guard can compare content when the stat proves nothing. This is
	 * the entry's own buffer, not a copy: the mirror replaces an entry's
	 * buffer on write rather than mutating it. */
	data: Uint8Array | null;
}

export interface RefreshResult {
	read: number;
	kept: number;
	removed: number;
}

/**
 * How old a file's mtime must be, when it is read, before an unchanged stat
 * is taken to mean unchanged content. Filesystems store mtime at up to 2 s
 * resolution (FAT/exFAT, and 1 s on some Android storage), so a file edited
 * twice within one tick at the same size keeps its stat. Trusting only stats
 * at least this old rules that out.
 */
const RACY_WINDOW_MS = 3000;

function baselineFrom(st: AdapterStatLike | null, data: Uint8Array, statTakenAt: number | null): AdapterBaseline {
	if (st === null) return { mtime: 0, ctime: 0, size: data.byteLength, trusted: false, data };
	const trusted = statTakenAt !== null && st.mtime > 0 && statTakenAt - st.mtime >= RACY_WINDOW_MS;
	return { mtime: st.mtime, ctime: st.ctime, size: st.size, trusted, data: trusted ? null : data };
}

function sameStat(base: AdapterBaseline, st: AdapterStatLike): boolean {
	return base.mtime === st.mtime && base.ctime === st.ctime && base.size === st.size;
}

function bytesEqual(a: Uint8Array, b: Uint8Array | null): boolean {
	if (b === null || a.byteLength !== b.byteLength) return false;
	for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false;
	return true;
}

function foldPath(path: string): string {
	return path.normalize("NFC").toLowerCase();
}

function flipCase(path: string): string {
	let out = "";
	for (const ch of path) {
		const lower = ch.toLowerCase();
		out += lower === ch ? ch.toUpperCase() : lower;
	}
	return out;
}

/** Two stats that describe the same file or folder. */
function sameEntry(a: AdapterStatLike, b: AdapterStatLike): boolean {
	return a.type === b.type && a.mtime === b.mtime && a.ctime === b.ctime && a.size === b.size;
}

function isGitInternal(path: string): boolean {
	return path === ".git" || path.startsWith(".git/");
}

function isWithin(path: string, root: string): boolean {
	return root === "" || path === root || path.startsWith(`${root}/`);
}

const FlushPhase = { Objects: 0, WorkingTree: 1, Index: 2, Rest: 3 } as const;
type FlushPhase = (typeof FlushPhase)[keyof typeof FlushPhase];

function flushPhaseOf(path: string): FlushPhase {
	if (!isGitInternal(path)) return FlushPhase.WorkingTree;
	if (path.startsWith(".git/objects/")) return FlushPhase.Objects;
	if (path === ".git/index") return FlushPhase.Index;
	return FlushPhase.Rest;
}

/**
 * `VaultMirror.flush()` found vault files that changed on the adapter after
 * the mirror read them, and wrote nothing. The paths are vault-relative.
 */
export class VaultMirrorExternalChangeError extends Error {
	constructor(readonly paths: string[]) {
		super(
			`${paths.length === 1 ? "A file" : `${paths.length} files`} changed while syncing ` +
				`(${paths.slice(0, 5).join(", ")}${paths.length > 5 ? ", …" : ""}). ` +
				"Nothing was overwritten; the next sync will include the change."
		);
		this.name = "VaultMirrorExternalChangeError";
	}
}

/**
 * `VaultMirror.flush()` would have created paths that differ only in letter
 * case (or accent encoding) from another path, on a filesystem that treats
 * them as one, and wrote nothing. Each group lists the vault-relative paths
 * that collide.
 */
export class VaultMirrorCaseCollisionError extends Error {
	/** `leftoverFolders` are existing folders in `groups` that still hold
	 * files while a folder whose name differs only in case is being created,
	 * typically a remote rename of the folder that only changed its case. */
	constructor(readonly groups: string[][], readonly leftoverFolders: string[] = [], partial = false) {
		super(describeCaseCollisions(groups, leftoverFolders, partial));
		this.name = "VaultMirrorCaseCollisionError";
	}
}

function describeCaseCollisions(groups: string[][], leftoverFolders: string[], partial: boolean): string {
	const leftovers = new Set(leftoverFolders);
	const sentences = groups.slice(0, 3).map((group) => {
		const old = group.find((p) => leftovers.has(p));
		if (old !== undefined) {
			const renamed = group.find((p) => p !== old) ?? old;
			return `The incoming changes move "${old}" to "${renamed}", which this device's file system ` +
				`treats as the same folder, and "${old}" still holds files (possibly ones that aren't ` +
				`synced, such as ignored files). Rename the folder to "${renamed}" or move those files ` +
				"out, then sync again.";
		}
		return `Can't sync ${group.map((p) => `"${p}"`).join(" and ")}: the names differ only in ` +
			"capitalization, and this device's file system treats them as the same. Rename or delete " +
			"one of them, on this device or another, then sync again.";
	});
	if (groups.length > 3) sentences.push(`${groups.length - 3} more like this.`);
	const outcome = partial
		? "Some old files were already removed; the next sync brings in their new versions."
		: "Nothing was changed.";
	return `${sentences.join(" ")} ${outcome}`;
}

// ---------------------------------------------------------------------------
// Classic Emscripten FS backend — real, mounted, and tested against the
// compiled module (see tests/libgit2/fs-backend-mount.test.ts)
// ---------------------------------------------------------------------------

/**
 * Emscripten's classic (non-WasmFS) filesystem lets a custom backend be
 * mounted via `FS.mount(backendModule, opts, mountpoint)`, where
 * `backendModule` provides `mount(mount)` returning a root node, plus
 * `node_ops` and `stream_ops` objects whose methods `FS`'s internal
 * dispatch calls synchronously.
 *
 * Everything in this section was corrected against the ACTUAL compiled
 * `build/dist/halyard-libgit2.js` glue — not Emscripten's upstream source,
 * which this build doesn't vendor a copy of — by reading the real, minified
 * `FS`/`MEMFS`/`NODEFS` implementations bundled into that file directly
 * (`node -e "require('...halyard-libgit2.js')..."` plus literal string
 * searches for `createNode(parent`, `stream_ops:{`, etc. — see this
 * project's phase notes / README for the exact commands). Several real,
 * consequential corrections came out of that versus the original
 * (unexecuted) scaffolding this replaced:
 *
 *   1. **`node_ops.lookup`/`mknod` must return a REAL `FS.FSNode`**, created
 *      via the generic `FS.createNode(parent, name, mode, dev)` (confirmed:
 *      this generic constructor exists distinctly from each backend's own
 *      `createNode` helper — MEMFS and NODEFS both call it internally and
 *      then assign `.node_ops`/`.stream_ops` themselves), not a bare
 *      `{ path }` object as the original scaffolding assumed. A node's mode
 *      bits (`S_IFDIR`/`S_IFREG`/`S_IFLNK` — genuine POSIX `st_mode`
 *      constants, confirmed via `FS.isDir`/`isFile`/`isLink`'s own
 *      `(mode&61440)===16384/32768/40960` checks in the compiled glue) must
 *      be set correctly, since `FS.mkdir`/`FS.mknod` dispatch on them.
 *   2. **`mknod` is the ONLY creation entry point for both files AND
 *      directories** — there is no separate `node_ops.mkdir`.
 *      `FS.mkdir(path, mode)` is real sugar for
 *      `FS.mknod(path, mode | S_IFDIR, 0)`, which resolves the parent and
 *      calls `parent.node_ops.mknod(parent, name, mode, dev)` — confirmed
 *      against both MEMFS's and NODEFS's real `mknod`, which branch on
 *      `FS.isDir(mode)` internally. The original scaffolding's `mknod`
 *      unconditionally wrote a (possibly zero-byte) *file*, which would have
 *      silently broken every directory creation once actually mounted.
 *   3. **`readdir` must NOT prepend `"."`/`".."`** — confirmed by reading
 *      NODEFS's real `readdir` (`return fs.readdirSync(path)`, Node's own
 *      `readdirSync` never includes dot-entries) and independently by the
 *      fact that `filter-smoke.test.ts`/`asyncify-double-suspension.test.ts`
 *      already pass real add→commit→checkout/fetch cycles through NODEFS
 *      without them. The original scaffolding's `[".", "..", ...]` prefix
 *      was untested and, per this evidence, wrong for what libgit2 actually
 *      needs.
 *   4. **`stream_ops.open`/`close`/`dup` are OPTIONAL and can be omitted** —
 *      confirmed by reading MEMFS's real `stream_ops`, which defines only
 *      `read`/`write`/`llseek`/`mmap`/`msync` (no `open`/`close`/`dup` at
 *      all — those exist on NODEFS only because NODEFS needs a real host fd
 *      to `open`/`close`). Since `VaultMirror`'s I/O is already
 *      synchronous/in-memory with no fd to manage, this backend omits them
 *      the same way MEMFS does.
 *   5. **`mmap`/`msync` are NOT implemented here** — MEMFS's real `mmap`
 *      reaches into `mmapAlloc`/`HEAP8`, internal Emscripten globals this
 *      build does not export to `Module`. Every operation this phase's test
 *      actually exercises (`git_repository_init`, `git_index_add_bypath`,
 *      `git_commit_create`, `git_checkout_head`) works without it — real
 *      evidence, not a guess — but a future caller whose libgit2 call graph
 *      needs to `mmap` a file through this mount (e.g. reading a large
 *      existing pack file) will hit `FS.checkOpExists`'s generic
 *      "unimplemented op" `ErrnoError` until this gap is closed. Flagged
 *      explicitly rather than silently omitted.
 *   6. **`node_ops.rename` must update BOTH `node.mirrorPath` AND
 *      `node.name`** — see `FsNode.name`'s own doc comment for the exact,
 *      real `GIT_ELOCKED` bug (`git_repository_init` failing on its very
 *      first config-file lock/write/rename cycle) this fixes, and why:
 *      FS's generic top-level `rename()` re-caches the renamed node under
 *      whatever `.name` it has *after* this backend's `rename` returns, so
 *      leaving `.name` stale poisons that cache for every later lookup of
 *      the old path. Confirmed by first reproducing the exact failure
 *      against a minimal from-scratch (non-`VaultMirror`) backend with
 *      per-call logging, then confirming the one-line fix resolved it,
 *      before applying the same fix here — see this repo's phase notes for
 *      the full reproduction.
 *
 * `errnoCodes` (below) is intentionally NOT hardcoded from reading the glue
 * — see `deriveErrnoCodes`'s own header comment for why these are derived
 * by probing the real, running module instead.
 */

/** The subset of Emscripten's `Module.FS` surface this backend needs beyond
 * `ErrnoError` — confirmed present on the real compiled module (see the
 * section header comment above for how). */
export interface EmscriptenFsGlobals {
	ErrnoError: new (errno: number) => Error & { errno: number };
	/** Generic node constructor — `FS.createNode(parent, name, mode, dev)`.
	 * Distinct from any one backend's own same-named helper (MEMFS/NODEFS
	 * each wrap this and then assign `node_ops`/`stream_ops`, which is
	 * exactly what this backend's `mount`/`lookup`/`mknod` do too). */
	createNode(parent: FsNode | null, name: string, mode: number, dev: number): FsNode;
	isDir(mode: number): boolean;
}

/** A table of filesystem callbacks FS invokes on a node — see `FsNode`. */
export type FsOpTable = Record<string, (...args: never[]) => unknown>;

/** An Emscripten `FS.FSNode` instance, structurally — real fields
 * (`mode`, `node_ops`, `stream_ops`) plus one custom field this backend
 * adds (`mirrorPath`, this mount's own bookkeeping of which `VaultMirror`
 * path the node corresponds to; real backends do the analogous thing —
 * NODEFS recomputes a real host path by walking `.parent`/`.name` instead,
 * but storing it directly is simpler and just as correct here since we
 * always know the path at node-creation time). */
export interface FsNode {
	mode: number;
	/** Real Emscripten `FSNode`s carry this; `rename` below MUST update it
	 * (see that method's comment) — a real bug found while testing this
	 * against the compiled module: FS's generic top-level `rename()` (which
	 * every syscall trap ultimately goes through) re-inserts the renamed
	 * node into its own internal name/hash cache using whatever `node.name`
	 * currently is, AFTER calling this backend's `node_ops.rename` but
	 * BEFORE returning — if this backend doesn't update `.name` itself, the
	 * node ends up cached under its OLD name forever, so a later, unrelated
	 * lookup for that old (now-deleted-from-VaultMirror) path gets a cache
	 * HIT instead of correctly missing, entirely bypassing this backend's
	 * own `node_ops.lookup`/`getattr`. Concretely: `git_repository_init`
	 * failed with `GIT_ELOCKED` ("failed to lock file
	 * '.git/config.lock' for writing") because after the FIRST successful
	 * config-lock-write-rename cycle, libgit2's OWN internal
	 * `git_fs_path_exists('.git/config.lock')` pre-check (before a SECOND,
	 * unrelated lock attempt elsewhere in init) got a false positive from
	 * this exact stale-cache-key bug. */
	name: string;
	/** The op tables FS assigns to every node it hands back (see
	 * `describeClassicFsBackend`). Typed loosely on purpose: FS calls these
	 * from its own syscall traps, this backend only ever *installs* them, and
	 * Emscripten's own backends each carry a different subset — so a precise
	 * signature here would describe FS's internals rather than this
	 * backend's contract. The tables this backend actually builds are fully
	 * typed at their definition site. */
	node_ops: FsOpTable;
	stream_ops: FsOpTable;
	mirrorPath?: string;
	/** Set by FS: the mount this node belongs to, and the next node in the
	 * same `FS.nameTable` hash bucket. Read only by `evictStaleFsNodes`. */
	mount?: unknown;
	name_next?: FsNode | null;
}

/** The part of Emscripten's FS name cache `evictStaleFsNodes` needs. */
export interface FsNameCache {
	nameTable: Array<FsNode | null | undefined> | null;
	hashRemoveNode(node: FsNode): void;
	isDir(mode: number): boolean;
}

/**
 * Drops FS's cached nodes for paths `mirror` no longer holds (or holds as the
 * other kind), and returns how many it dropped. Call it after anything
 * removes entries from the mirror without going through FS, such as
 * `VaultMirror.refresh()`.
 *
 * FS resolves every path component through its `nameTable` cache first and
 * asks the backend only on a miss, so a cached node outlives the mirror
 * entry it stood for. A stale directory node is the dangerous one: `mkdir`
 * of that path then fails with EEXIST while `stat` says ENOENT, which
 * libgit2 reports as "cannot access component in path". That happens when a
 * folder deleted outside git is recreated by a checkout, or when a failed
 * clone's `.git` is discarded and the clone is retried. Evicting only
 * removes nodes from the cache: an open stream keeps its node, and every op
 * on it resolves through `mirrorPath`.
 */
export function evictStaleFsNodes(fs: FsNameCache, mirror: VaultMirror, mount: unknown): number {
	const table = fs.nameTable;
	// Not an array means this build renamed or dropped FS's internals; skip
	// eviction rather than fail every refresh.
	if (!Array.isArray(table)) return 0;
	const stale: FsNode[] = [];
	for (const head of table) {
		for (let node = head ?? null; node !== null; node = node.name_next ?? null) {
			if (node.mount !== mount) continue;
			const path = node.mirrorPath;
			if (path === undefined || path === "") continue;
			if (!mirror.has(path) || mirror.stat(path).isDirectory !== fs.isDir(node.mode)) {
				stale.push(node);
			}
		}
	}
	for (const node of stale) fs.hashRemoveNode(node);
	return stale.length;
}

/** Genuine POSIX `st_mode` file-type bits (`S_IFDIR`/`S_IFREG`/`S_IFLNK`) —
 * confirmed against the compiled glue's own `FS.isDir`/`isFile`/`isLink`
 * (`(mode & 0o170000) === 0o040000/0o100000/0o120000`). Unlike the errno
 * table, these are standard POSIX values Emscripten does not remap, so
 * hardcoding them here (unlike `VaultMirrorErrorCode`'s numbers) is safe. */
const S_IFDIR = 0o040000;
const S_IFREG = 0o100000;

export interface ClassicFsBackendGlobals extends EmscriptenFsGlobals {
	/** Emscripten's runtime errno table, mapping symbolic codes to that
	 * runtime's actual (non-POSIX) integers — see `deriveErrnoCodes`. */
	errnoCodes: Record<FsBackendErrnoCode, number>;
	/**
	 * Backing for `mmap`/`msync` (see `stream_ops.mmap`'s doc comment below
	 * for why these were added this phase, and exactly what real gap they
	 * close). Both optional: omitting them keeps the old, documented
	 * behavior (an `ENOSYS`-shaped failure on any `mmap` attempt) for any
	 * existing caller that doesn't provide them — e.g.
	 * `tests/libgit2/fs-backend-mount.test.ts`, whose init/stage/commit/
	 * checkout cycle never needed `mmap` and predates this addition.
	 *
	 * `getHeapU8` is a live GETTER, not a snapshot: Emscripten's `HEAPU8`
	 * typed array is reassigned to a new buffer on WASM memory growth
	 * (confirmed by reading the compiled glue's `updateMemoryViews()`), so
	 * caching a single `Uint8Array` reference at construction time would
	 * silently start writing into a detached, stale buffer the moment the
	 * heap ever grows after this backend is built.
	 */
	malloc?: (size: number) => number;
	getHeapU8?: () => Uint8Array;
}

/**
 * Empirically derives `errnoCodes` by provoking real failures against a
 * throwaway MEMFS scratch directory on the SAME running module `Module.FS`
 * belongs to — rather than hardcoding numbers read out of one specific
 * compiled build (this build's numbers were confirmed to be
 * `{ENOENT:44, EEXIST:20, ENOTDIR:54, EISDIR:31, ENOTEMPTY:55, EIO:29,
 * ENOSYS:52}` by literally decompiling `build/dist/halyard-libgit2.js`, but
 * per `VaultMirrorErrorCode`'s own header comment, trusting a hand-copied
 * number with no compiler/runtime to check it against is exactly the
 * "guessed ABI detail" this project's honesty standard warns against —
 * these numbers come from Emscripten's bundled musl errno table, which is
 * NOT POSIX-standard and DOES shift across Emscripten versions/configs).
 *
 * `ENOENT`/`EEXIST`/`ENOTDIR`/`EISDIR`/`ENOTEMPTY` are derived by actually
 * triggering each condition against MEMFS (present in every Emscripten
 * classic-FS build, confirmed via `Module.FS.filesystems.MEMFS`) and reading
 * the resulting `ErrnoError.errno`. `EIO` and `ENOSYS` could not be
 * triggered this way without deep, version-fragile spelunking (no MEMFS
 * operation reliably produces either — verified by trying `readlink` on a
 * regular file, which gives `EINVAL`, not `ENOSYS`, and by there being no
 * natural way to force a real I/O failure out of an in-memory backend), so
 * those two fall back to the values confirmed by the decompilation above,
 * with this comment as the explicit, honest caveat for whoever rebuilds
 * against a different Emscripten version: if this mount's error mapping
 * ever looks wrong specifically for an `ENOSYS`/`EIO` case (e.g. the
 * deliberate `symlink`/`readlink` rejection below), re-derive these two by
 * decompiling the new build the same way, or find a reliable MEMFS-level
 * trigger for them.
 */
export function deriveErrnoCodes(Module: {
	FS: {
		mkdir(path: string): void;
		writeFile(path: string, data: string): void;
		rmdir(path: string): void;
		unlink(path: string): void;
		stat(path: string): unknown;
		readlink(path: string): unknown;
	};
}): Record<FsBackendErrnoCode, number> {
	const probe = (fn: () => void): number => {
		try {
			fn();
			throw new Error("deriveErrnoCodes: probe unexpectedly did not throw");
		} catch (err) {
			const errno = (err as { errno?: number }).errno;
			if (typeof errno !== "number") throw err;
			return errno;
		}
	};

	const FS = Module.FS;
	const root = "/__halyard_errno_probe__";
	FS.mkdir(root);
	FS.mkdir(`${root}/dir`);
	FS.writeFile(`${root}/file`, "x");
	FS.mkdir(`${root}/nonempty`);
	FS.writeFile(`${root}/nonempty/f`, "x");

	const codes: Record<FsBackendErrnoCode, number> = {
		ENOENT: probe(() => FS.stat(`${root}/does-not-exist`)),
		EEXIST: probe(() => FS.mkdir(`${root}/dir`)),
		ENOTDIR: probe(() => FS.mkdir(`${root}/file/child`)),
		EISDIR: probe(() => FS.unlink(`${root}/dir`)),
		ENOTEMPTY: probe(() => FS.rmdir(`${root}/nonempty`)),
		EINVAL: probe(() => FS.readlink(`${root}/file`)),
		// See header comment: not reliably triggerable via MEMFS, so these
		// two are the decompiled, cited fallback values for this build.
		EIO: 29,
		ENOSYS: 52,
	};

	return codes;
}

/**
 * Builds a real, mountable classic-FS backend (`mount`/`node_ops`/
 * `stream_ops`) wired to `mirror`. Pass the result to
 * `Module.FS.mount(backend, opts, mountpoint)` — see
 * `tests/libgit2/fs-backend-mount.test.ts` for a real, passing
 * mount→add→commit→checkout→flush cycle through this exact function against
 * the compiled module (not NODEFS).
 */
export function describeClassicFsBackend(mirror: VaultMirror, globals: ClassicFsBackendGlobals) {
	const rethrow = (err: unknown): never => {
		if (err instanceof VaultMirrorError) {
			throw new globals.ErrnoError(globals.errnoCodes[err.code]);
		}
		throw new globals.ErrnoError(globals.errnoCodes.EIO);
	};

	function childPath(parent: FsNode, name: string): string {
		const parentPath = parent.mirrorPath ?? "";
		return parentPath === "" ? name : `${parentPath}/${name}`;
	}

	function attach(node: FsNode, path: string): FsNode {
		node.mirrorPath = path;
		node.node_ops = node_ops;
		node.stream_ops = stream_ops;
		return node;
	}

	const node_ops = {
		getattr(node: FsNode) {
			try {
				const stat = mirror.stat(node.mirrorPath ?? "");
				const mtime = new Date(stat.mtimeMs);
				const ctime = new Date(stat.ctimeMs);
				return {
					dev: 0,
					ino: 0,
					mode: node.mode,
					nlink: 1,
					uid: 0,
					gid: 0,
					rdev: 0,
					size: stat.size,
					atime: mtime,
					mtime,
					ctime,
					blksize: 4096,
					blocks: Math.ceil(stat.size / 4096),
				};
			} catch (err) {
				return rethrow(err);
			}
		},
		setattr(node: FsNode, attr: { mode?: number; size?: number }) {
			if (attr.mode !== undefined) node.mode = attr.mode;
			if (attr.size !== undefined) {
				const path = node.mirrorPath ?? "";
				try {
					const existing = mirror.has(path) ? mirror.readFile(path) : new Uint8Array(0);
					const resized = new Uint8Array(attr.size);
					resized.set(existing.subarray(0, Math.min(existing.byteLength, attr.size)));
					mirror.writeFile(path, resized);
				} catch (err) {
					rethrow(err);
				}
			}
		},
		lookup(parent: FsNode, name: string) {
			const path = childPath(parent, name);
			if (!mirror.has(path)) throw new globals.ErrnoError(globals.errnoCodes.ENOENT);
			const isDir = mirror.stat(path).isDirectory;
			// VaultMirror deliberately has no POSIX permission metadata: Obsidian's
			// adapters cannot preserve it across desktop and mobile.  Synthesizing
			// 0777 here made libgit2 treat every ordinary vault file as executable
			// and stage a whole-vault 100644 -> 100755 mode-only change on mobile.
			// Use conventional modes instead: searchable directories and
			// non-executable regular files.
			const mode = isDir ? S_IFDIR | 0o755 : S_IFREG | 0o644;
			const node = globals.createNode(parent, name, mode, 0);
			return attach(node, path);
		},
		mknod(parent: FsNode, name: string, mode: number, dev: number) {
			const path = childPath(parent, name);
			try {
				if (globals.isDir(mode)) mirror.mkdir(path);
				else mirror.writeFile(path, new Uint8Array(0));
			} catch (err) {
				return rethrow(err);
			}
			const node = globals.createNode(parent, name, mode, dev);
			return attach(node, path);
		},
		unlink(parent: FsNode, name: string) {
			try {
				mirror.unlink(childPath(parent, name));
			} catch (err) {
				rethrow(err);
			}
		},
		rmdir(parent: FsNode, name: string) {
			try {
				mirror.rmdir(childPath(parent, name));
			} catch (err) {
				rethrow(err);
			}
		},
		rename(oldNode: FsNode, newParent: FsNode, newName: string) {
			const to = childPath(newParent, newName);
			try {
				mirror.rename(oldNode.mirrorPath ?? "", to);
				oldNode.mirrorPath = to;
				// MUST update `.name` too — see FsNode.name's doc comment for
				// the real GIT_ELOCKED bug this fixes.
				oldNode.name = newName;
			} catch (err) {
				rethrow(err);
			}
		},
		readdir(node: FsNode) {
			try {
				return mirror.readdir(node.mirrorPath ?? "");
			} catch (err) {
				return rethrow(err);
			}
		},
		// `node_ops.symlink`'s real signature is `(parent, newName, oldpath)`
		// — confirmed against NODEFS's own `symlink(parent,newName,oldpath)`.
		symlink(parent: FsNode, name: string, target: string) {
			try {
				mirror.symlink(target, childPath(parent, name));
			} catch (err) {
				rethrow(err);
			}
		},
		// NOT a passthrough to `mirror.readlink()` (which unconditionally
		// throws ENOSYS — VaultMirror has no symlink concept at all): a real
		// bug found while testing this against the compiled module.
		// `git_repository_init` itself failed ("failed to resolve path
		// '/repo/.git/': Function not implemented", i.e. ENOSYS) because
		// libgit2's own path-resolution walk speculatively calls `readlink()`
		// on each existing path component to check whether it's a symlink to
		// follow — completely normal realpath-style behavior any real
		// filesystem's `readlink()` answers with ENOENT (missing) or EINVAL
		// (exists, but isn't a symlink), never ENOSYS (which means "this
		// filesystem/operation doesn't exist at all" and made libgit2 treat
		// the probe as a hard failure instead of "not a symlink, keep
		// going"). Since nothing in a `VaultMirror` is ever a symlink, an
		// existing path is always the EINVAL case.
		readlink(node: FsNode) {
			const path = node.mirrorPath ?? "";
			if (!mirror.has(path)) throw new globals.ErrnoError(globals.errnoCodes.ENOENT);
			throw new globals.ErrnoError(globals.errnoCodes.EINVAL);
		},
	};

	const stream_ops = {
		// No `open`/`close`/`dup` — optional, and unneeded for an in-memory
		// backend with no real fd; see the section header comment (point 4).
		read(
			stream: { node: FsNode },
			buffer: Uint8Array,
			offset: number,
			length: number,
			position: number
		): number {
			let data: Uint8Array;
			try {
				data = mirror.readFile(stream.node.mirrorPath ?? "");
			} catch (err) {
				return rethrow(err);
			}
			const end = Math.min(position + length, data.byteLength);
			const n = Math.max(0, end - position);
			if (n > 0) buffer.set(data.subarray(position, end), offset);
			return n;
		},
		write(
			stream: { node: FsNode },
			buffer: Uint8Array,
			offset: number,
			length: number,
			position: number
		): number {
			const path = stream.node.mirrorPath ?? "";
			let existing: Uint8Array;
			try {
				existing = mirror.has(path) ? mirror.readFile(path) : new Uint8Array(0);
			} catch {
				existing = new Uint8Array(0);
			}
			const end = position + length;
			const merged = new Uint8Array(Math.max(existing.byteLength, end));
			merged.set(existing);
			merged.set(buffer.subarray(offset, offset + length), position);
			try {
				mirror.writeFile(path, merged);
			} catch (err) {
				return rethrow(err);
			}
			return length;
		},
		llseek(stream: { position: number; node: FsNode }, offset: number, whence: number): number {
			// whence: 0 = SEEK_SET, 1 = SEEK_CUR, 2 = SEEK_END — standard
			// POSIX values, unlike the errno table these are NOT
			// runtime-specific, so hardcoding them here is safe (confirmed
			// against both MEMFS's and NODEFS's real `llseek`).
			let position = offset;
			if (whence === 1) position += stream.position;
			else if (whence === 2) {
				try {
					position += mirror.stat(stream.node.mirrorPath ?? "").size;
				} catch {
					// leave position as-is; a subsequent read/write will surface
					// the real error via its own mirror call.
				}
			}
			if (position < 0) throw new globals.ErrnoError(globals.errnoCodes.EIO);
			return position;
		},
		/**
		 * A real gap found and closed this phase, exactly where
		 * `fs-backend.ts`'s own prior-phase header comment predicted it
		 * would: a real network fetch into a `VaultMirror`-backed repo (as
		 * opposed to the NODEFS-backed fetch tests in
		 * `http-transport-auth.test.ts`) failed with libgit2's
		 * `git_indexer`/ODB machinery reporting "failed to mmap" — the
		 * incoming packfile gets `mmap`'d to build its `.idx`, and this
		 * backend had no `mmap`/`msync` at all (see this file's own header
		 * comment, point 5, from before this phase).
		 *
		 * Unlike MEMFS's real `mmap` (which reaches into Emscripten-internal
		 * `mmapAlloc`/`HEAP8` globals this build doesn't export to `Module`,
		 * per this file's header comment), this implementation doesn't need
		 * those: it just copies the requested byte range into a fresh
		 * `Module._malloc`'d buffer via `globals.malloc`/`globals.getHeapU8`
		 * (both already exported and used elsewhere — see `engine.ts`'s
		 * marshaling helpers) and always reports `allocated: true`, so `FS`'s
		 * generic `munmap` path always frees it rather than assuming it
		 * aliases the wasm heap directly (which it never does here). `msync`
		 * mirrors MEMFS's own real implementation: delegate straight to this
		 * backend's own `write` above.
		 *
		 * Falls back to the pre-existing "unimplemented" behavior when
		 * `malloc`/`getHeapU8` aren't provided (`ClassicFsBackendGlobals`
		 * marks them optional specifically so an existing caller that never
		 * needed `mmap` — e.g. `fs-backend-mount.test.ts` — isn't forced to
		 * wire them up).
		 */
		mmap(
			stream: { node: FsNode },
			length: number,
			position: number
		): { ptr: number; allocated: boolean } {
			if (!globals.malloc || !globals.getHeapU8) {
				throw new globals.ErrnoError(globals.errnoCodes.ENOSYS);
			}
			let data: Uint8Array;
			try {
				data = mirror.has(stream.node.mirrorPath ?? "")
					? mirror.readFile(stream.node.mirrorPath ?? "")
					: new Uint8Array(0);
			} catch (err) {
				return rethrow(err);
			}
			const ptr = globals.malloc(Math.max(length, 1));
			if (!ptr) throw new globals.ErrnoError(globals.errnoCodes.EIO);
			const slice = data.subarray(position, position + length);
			globals.getHeapU8().set(slice, ptr);
			return { ptr, allocated: true };
		},
		msync(
			stream: { node: FsNode },
			buffer: Uint8Array,
			offset: number,
			length: number,
			_mmapFlags: unknown
		): number {
			stream_ops.write(stream, buffer, 0, length, offset);
			return 0;
		},
	};

	return {
		mount(_mountInfo: { opts: unknown; mountpoint: string }): FsNode {
			const root = globals.createNode(null, "/", S_IFDIR | 0o755, 0);
			return attach(root, "");
		},
		node_ops,
		stream_ops,
	};
}
