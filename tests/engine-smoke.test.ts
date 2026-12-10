/**
 * End-to-end smoke test: the PLUGIN's `GitEngine` (src/git/engine.ts) driven
 * against the REAL compiled libgit2-WASM module (same artifact
 * `tests/libgit2/*.test.ts` already prove works), backed by a `MockAdapter`
 * (the same in-memory `DataAdapterLike` mock every other adapter-facing test
 * in this repo uses) via `VaultMirror` — no Obsidian, network disabled
 * unless a test explicitly starts a real local HTTP git server. This is what
 * proves the engine cutover for real: `GitEngine` no longer wraps
 * the libgit2 binding, it wraps `Libgit2Module`/`Libgit2Repository`.
 *
 * Skipped (not failed) when the compiled module doesn't exist — same
 * convention every `tests/libgit2/*.test.ts` file uses.
 */

import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createGitEngine, GitEngine } from "../src/git/engine";
import { wrapLibgit2Module } from "../src/git/libgit2/engine";
import type { RequestUrlLike } from "../src/git/http-client";
import type { GitCryptKeyMaterial } from "../src/auth/secrets";
import { startGitHttpBackend } from "./libgit2/helpers/git-http-backend";
import { MockAdapter } from "./helpers/mock-adapter";
import { VaultMirrorCaseCollisionError, VaultMirrorExternalChangeError } from "../src/git/libgit2/fs-backend";
import { CaseInsensitiveAdapter } from "./helpers/case-insensitive-adapter";
import { loadModuleFactory } from "./libgit2/helpers/test-module";
import { upsertManagedPluginPolicyBlock } from "../src/sync/plugin-policy";
import { ConflictResolver, type ParkedConflict } from "../src/sync/conflicts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const MODULE_JS = join(__dirname, "..", "src", "git", "libgit2", "build", "dist", "halyard-libgit2.js");

const factory = loadModuleFactory(MODULE_JS);

const noRequestUrl: RequestUrlLike = async () => {
	throw new Error("network disabled in this test");
};

async function makeEngine(
	adapter: MockAdapter,
	requestUrl: RequestUrlLike = noRequestUrl,
	getGitCryptKeys?: () => Promise<Map<string, GitCryptKeyMaterial>>,
	autoMergeOverlappingEdits?: boolean
): Promise<GitEngine> {
	return createGitEngine({
		instantiateModule: () => factory!(),
		wrapModule: (rawModule, requestUrlFn) => wrapLibgit2Module(rawModule, { requestUrl: requestUrlFn }),
		requestUrl,
		adapter,
		author: { name: "Test", email: "test@localhost" },
		configDir: ".obsidian",
		getGitCryptKeys,
		autoMergeOverlappingEdits,
	});
}

function git(args: string[], cwd: string): string {
	return execFileSync("git", args, { cwd }).toString("utf8").trim();
}

describe.skipIf(factory === null)("GitEngine against the real compiled libgit2 module", () => {
	it("init, status, commit, modify, delete round-trip", async () => {
		const adapter = new MockAdapter();
		const engine = await makeEngine(adapter);

		await engine.initFromExistingVault({
			url: "https://example.com/vault.git",
			defaultBranch: "main",
		});
		expect(await engine.getRemoteUrl()).toBe("https://example.com/vault.git");
		expect(await adapter.read(".git/config")).toContain("filemode = false");
		// Unborn HEAD (no commit yet): libgit2's `git_repository_head` reports
		// GIT_EUNBORNBRANCH, which `Libgit2Repository.currentBranch()` maps to
		// null (documented, matching resolveRef's null-on-absent contract) —
		// a real, deliberate behavior of `currentBranch`,
		// which reads the symbolic HEAD target directly without needing a
		// real commit to exist.
		expect(await engine.currentBranch()).toBeNull();

		// New files, including ignored ones that must not show up.
		await adapter.write("note.md", "# hello\n");
		await adapter.mkdir("sub");
		await adapter.write("sub/nested.md", "nested\n");
		await adapter.mkdir(".obsidian");
		await adapter.write(".obsidian/workspace.json", "{}");
		await adapter.mkdir(".trash");
		await adapter.write(".trash/old.md", "gone");

		const changes = await engine.getChangedFiles();
		expect([...changes].sort((a, b) => a.path.localeCompare(b.path))).toEqual([
			{ path: "note.md", status: "added" },
			{ path: "sub/nested.md", status: "added" },
		]);

		const oid = await engine.stageAndCommit("vault sync: test");
		expect(oid).toMatch(/^[0-9a-f]{40}$/);
		expect(await engine.localRef("main")).toBe(oid);

		// Clean tree -> no commit.
		expect(await engine.getChangedFiles()).toEqual([]);
		expect(await engine.stageAndCommit("noop")).toBeNull();

		// Modify + delete, made directly against the adapter (standing in for a
		// direct Obsidian edit made between sync cycles) — proves
		// getChangedFiles() actually re-hydrates from the adapter each call
		// rather than relying on a stale in-memory snapshot.
		await adapter.write("note.md", "# hello world\n");
		await adapter.remove("sub/nested.md");
		expect([...(await engine.getChangedFiles())].sort((a, b) => a.path.localeCompare(b.path))).toEqual([
			{ path: "note.md", status: "modified" },
			{ path: "sub/nested.md", status: "deleted" },
		]);

		const second = await engine.stageAndCommit("vault sync: edit");
		expect(second).toMatch(/^[0-9a-f]{40}$/);
		expect(second).not.toBe(oid);
		expect(await engine.getChangedFiles()).toEqual([]);

		await engine.close();
	});

	it("ensureRemote force-overwrites an already-configured remote URL", async () => {
		const adapter = new MockAdapter();
		const engine = await makeEngine(adapter);
		await engine.initFromExistingVault({ url: "git@github.com:owner/vault.git" });
		expect(await engine.getRemoteUrl()).toBe("git@github.com:owner/vault.git");

		// Simulates opening a vault whose .git predates this plugin (e.g.
		// cloned by hand over SSH) — main.ts calls this on every startup
		// before scheduling syncs, so the repo's actual remote always matches
		// the validated settings.remoteUrl instead of whatever was on disk.
		await engine.ensureRemote("https://github.com/owner/vault.git");
		expect(await engine.getRemoteUrl()).toBe("https://github.com/owner/vault.git");

		await engine.close();
	});

	it("commits index-only plugin removals and leaves unrelated shared plugins tracked", async () => {
		const adapter = new MockAdapter();
		const engine = await makeEngine(adapter);
		await engine.initFromExistingVault({
			url: "https://example.com/vault.git",
			defaultBranch: "main",
		});
		await adapter.mkdir(".obsidian/plugins/shared");
		await adapter.mkdir(".obsidian/plugins/local");
		await adapter.mkdir(".obsidian/plugins/local/nested");
		await adapter.write(".obsidian/plugins/shared/main.js", "shared");
		await adapter.write(".obsidian/plugins/local/main.js", "local");
		await adapter.write(".obsidian/plugins/local/nested/missing.bin", "tracked before local deletion");
		await engine.stageAndCommit("seed plugins");

		const policy = [".obsidian/plugins/local/"];
		await adapter.write(".gitignore", upsertManagedPluginPolicyBlock("", policy));
		await engine.stageAndCommit("record managed policy");
		await adapter.remove(".obsidian/plugins/local/nested/missing.bin");

		const migration = await engine.migratePluginPolicy(
			policy,
			[
				".obsidian/plugins/local/main.js",
				".obsidian/plugins/local/manifest.json",
			],
			"migrate local plugin"
		);
		expect(migration.trackedPaths).toEqual([
			".obsidian/plugins/local/main.js",
			".obsidian/plugins/local/nested/missing.bin",
		]);
		expect(migration.commitOid).not.toBeNull();
		expect(typeof migration.commitOid).toBe("string");
		expect(migration.commitOid as string).toMatch(/^[0-9a-f]{40}$/);
		expect(await adapter.read(".obsidian/plugins/local/main.js")).toBe("local");
		expect(await engine.getTrackedPaths([".obsidian/plugins/local/main.js"])).toEqual([]);
		expect(await engine.getTrackedPaths([".obsidian/plugins/local/nested/missing.bin"])).toEqual([]);
		expect(await engine.getTrackedPaths([".obsidian/plugins/shared/main.js"])).toEqual([
			".obsidian/plugins/shared/main.js",
		]);

		// A retry after the managed block is already committed is a safe no-op,
		// including when the previous attempt had already removed the index entry.
		const retry = await engine.migratePluginPolicy(policy, [".obsidian/plugins/local/main.js"], "retry");
		expect(retry.commitOid).toBeNull();
		expect(await adapter.read(".obsidian/plugins/local/main.js")).toBe("local");
		await engine.close();
	});

	it("treats plugin settings files as exact paths during migration", async () => {
		const adapter = new MockAdapter();
		const engine = await makeEngine(adapter);
		await engine.initFromExistingVault({
			url: "https://example.com/vault.git",
			defaultBranch: "main",
		});
		await adapter.mkdir(".obsidian/plugins/settings");
		await adapter.write(".obsidian/plugins/settings/data.json", "local settings");
		await adapter.write(".obsidian/plugins/settings/data.json.bak", "tracked backup");
		await engine.stageAndCommit("seed plugin settings");
		await adapter.remove(".obsidian/plugins/settings/data.json.bak");

		const migration = await engine.migratePluginPolicy(
			[".obsidian/plugins/settings/data.json"],
			[".obsidian/plugins/settings/data.json"],
			"keep settings local"
		);

		expect(migration.trackedPaths).toEqual([".obsidian/plugins/settings/data.json"]);
		expect(await engine.getTrackedPaths([".obsidian/plugins/settings/data.json"])).toEqual([]);
		expect(await engine.getTrackedPaths([".obsidian/plugins/settings/data.json.bak"])).toEqual([
			".obsidian/plugins/settings/data.json.bak",
		]);
		await engine.close();
	});

	it("refuses migration when the managed gitignore block is malformed", async () => {
		const adapter = new MockAdapter();
		const engine = await makeEngine(adapter);
		await engine.initFromExistingVault({ url: "https://example.com/vault.git", defaultBranch: "main" });
		await adapter.mkdir(".obsidian/plugins/local");
		await adapter.write(".obsidian/plugins/local/main.js", "local");
		await engine.stageAndCommit("seed plugin");
		const malformed = "# user line\n# BEGIN HALYARD SYNC PLUGIN POLICY\n";
		await adapter.write(".gitignore", malformed);

		await expect(engine.migratePluginPolicy(
			[".obsidian/plugins/local/"],
			[".obsidian/plugins/local/main.js"],
			"should not migrate"
		)).rejects.toThrow(/managed \.gitignore block is malformed/);
		expect(await adapter.read(".gitignore")).toBe(malformed);
		expect(await engine.getTrackedPaths([".obsidian/plugins/local/main.js"])).toEqual([
			".obsidian/plugins/local/main.js",
		]);
		await engine.close();
	});

	it("manages its own 'halyard-sync' remote by default, never touching a pre-existing 'origin'", async () => {
		const adapter = new MockAdapter();

		// Simulates a vault the user already had cloned/managed by hand, with
		// their own "origin" pointed wherever their own tooling expects —
		// created via an engine explicitly configured with remote: "origin"
		// to stand in for that pre-existing, user-owned remote.
		const userOwnedEngine = await createGitEngine({
			instantiateModule: () => factory!(),
			wrapModule: (rawModule, requestUrlFn) => wrapLibgit2Module(rawModule, { requestUrl: requestUrlFn }),
			requestUrl: noRequestUrl,
			adapter,
			author: { name: "Test", email: "test@localhost" },
			configDir: ".obsidian",
			remote: "origin",
		});
		await userOwnedEngine.initFromExistingVault({ url: "git@github.com:owner/vault.git" });
		await userOwnedEngine.close();

		// Halyard Sync opens the SAME on-disk repo with its normal (default)
		// engine config — no explicit `remote` override, same as production.
		const engine = await makeEngine(adapter);
		await engine.ensureRemote("https://github.com/owner/vault.git");

		expect(await engine.getRemoteUrl()).toBe("https://github.com/owner/vault.git");

		// The user's own "origin" must be completely untouched.
		const stillUserOwned = await createGitEngine({
			instantiateModule: () => factory!(),
			wrapModule: (rawModule, requestUrlFn) => wrapLibgit2Module(rawModule, { requestUrl: requestUrlFn }),
			requestUrl: noRequestUrl,
			adapter,
			author: { name: "Test", email: "test@localhost" },
			configDir: ".obsidian",
			remote: "origin",
		});
		expect(await stillUserOwned.getRemoteUrl()).toBe("git@github.com:owner/vault.git");

		await engine.close();
		await stillUserOwned.close();
	});

	it("currentBranch reports whatever branch is actually checked out, not a hardcoded default", async () => {
		// The exact mechanism main.ts's adoptExistingRepo() relies on to sync
		// settings.branch to an already-existing repo's REAL branch (which may
		// not be "main") before handing off to the orchestrator.
		const adapter = new MockAdapter();
		const engine = await makeEngine(adapter);
		await engine.initFromExistingVault({
			url: "https://example.com/v.git",
			defaultBranch: "master",
		});
		await adapter.write("a.md", "a");
		await engine.stageAndCommit("first");
		expect(await engine.currentBranch()).toBe("master");
		await engine.close();
	});

	it("reports refs and ahead/behind for a fresh repo", async () => {
		const adapter = new MockAdapter();
		const engine = await makeEngine(adapter);
		await engine.initFromExistingVault({ url: "https://example.com/v.git" });
		await adapter.write("a.md", "a");
		await engine.stageAndCommit("first");

		expect(await engine.remoteTrackingRef("main")).toBeNull();
		const ab = await engine.aheadBehind("main");
		expect(ab.state).toBe("ahead");
		expect(ab.approximate).toBe(true);

		// mergeUpstream with nothing fetched is a no-op.
		expect(await engine.mergeUpstream("main")).toEqual({ kind: "uptodate" });

		await engine.close();
	});
});

// ---------------------------------------------------------------------------
// Divergent history over a real local HTTP git server: real conflicts,
// hard resets, and conflict stats.
// ---------------------------------------------------------------------------

/** Rewrites `https://`/`http://` to the real server's own scheme — the
 * plugin's `GitEngine` is only ever pointed at HTTPS URLs in production, but
 * the local `git http-backend` test server has no real TLS listener, same
 * substitution `tests/libgit2/http-transport-auth.test.ts` documents and
 * uses for the same reason. */
function makeRealRequestUrl(): RequestUrlLike {
	return async (param) => {
		const res = await fetch(param.url, {
			method: param.method ?? "GET",
			headers: param.headers,
			body: param.body,
		});
		const arrayBuffer = await res.arrayBuffer();
		const headers: Record<string, string> = {};
		res.headers.forEach((v, k) => (headers[k] = v));
		return { status: res.status, headers, arrayBuffer };
	};
}

/**
 * Builds a real bare repo (served over a real local smart-HTTP server) with
 * one shared base commit on `main` — the scaffolding a test then diverges
 * from two directions: the `GitEngine` under test (which clones it and
 * commits locally) and a real `git` CLI working copy standing in for
 * "another device already pushed a conflicting change" (pushed straight to
 * the same bare repo, bypassing `GitEngine` entirely — this is test
 * scaffolding, not something under test).
 */
async function setupSharedRemote(filepath: string) {
	const tmpRoot = mkdtempSync(join(tmpdir(), "halyard-engine-smoke-"));
	const bareDir = join(tmpRoot, "remote.git");
	git(["init", "--bare", "-b", "main", "remote.git"], tmpRoot);

	const seedDir = join(tmpRoot, "seed");
	git(["init", "-b", "main", "seed"], tmpRoot);
	writeFileSync(join(seedDir, filepath), "base\n");
	git(["add", "."], seedDir);
	git(["-c", "user.email=seed@test", "-c", "user.name=Seed", "commit", "-m", "base"], seedDir);
	git(["push", bareDir, "main"], seedDir);
	const baseOid = git(["rev-parse", "main"], seedDir);

	const server = await startGitHttpBackend(tmpRoot, "remote.git");
	return { server, seedDir, bareDir, baseOid };
}

/** Advances the real `git` CLI seed working copy and pushes straight to the
 * bare repo — the "another device changed this too" half of the scenario. */
function pushRemoteChange(seedDir: string, bareDir: string, filepath: string, content: string, message: string): string {
	writeFileSync(join(seedDir, filepath), content);
	git(["add", "."], seedDir);
	git(["-c", "user.email=seed@test", "-c", "user.name=Seed", "commit", "-m", message], seedDir);
	git(["push", bareDir, "main"], seedDir);
	return git(["rev-parse", "main"], seedDir);
}

function writePluginFixtures(seedDir: string): void {
	for (const directory of [
		".obsidian/plugins/local/nested",
		".obsidian/plugins/settings",
	]) {
		mkdirSync(join(seedDir, directory), { recursive: true });
	}
	writeFileSync(join(seedDir, ".obsidian/plugins/local/main.js"), "local code\n");
	writeFileSync(join(seedDir, ".obsidian/plugins/local/manifest.json"), "{\"id\":\"local\"}\n");
	writeFileSync(join(seedDir, ".obsidian/plugins/local/styles.css"), "body {}\n");
	writeFileSync(join(seedDir, ".obsidian/plugins/local/data.json"), Buffer.from([0, 255, 1, 2]));
	writeFileSync(join(seedDir, ".obsidian/plugins/local/nested/extra.bin"), Buffer.from([9, 8, 0, 7]));
	writeFileSync(join(seedDir, ".obsidian/plugins/settings/main.js"), "settings code\n");
	writeFileSync(join(seedDir, ".obsidian/plugins/settings/data.json"), Buffer.from([3, 0, 254, 6]));
	writeFileSync(join(seedDir, ".obsidian/community-plugins.json"), Buffer.from([123, 0, 125]));
	git(["add", "."], seedDir);
	git(["-c", "user.email=seed@test", "-c", "user.name=Seed", "commit", "-m", "plugin fixtures"], seedDir);
}

function pushPluginPolicy(seedDir: string, bareDir: string): string {
	const policy = upsertManagedPluginPolicyBlock("", [
		".obsidian/community-plugins.json",
		".obsidian/plugins/absent/",
		".obsidian/plugins/local/",
		".obsidian/plugins/settings/data.json",
	]);
	writeFileSync(join(seedDir, ".gitignore"), policy);
	git([
		"rm", "--cached", "--quiet",
		".obsidian/community-plugins.json",
		".obsidian/plugins/local/data.json",
		".obsidian/plugins/local/main.js",
		".obsidian/plugins/local/manifest.json",
		".obsidian/plugins/local/nested/extra.bin",
		".obsidian/plugins/local/styles.css",
		".obsidian/plugins/settings/data.json",
	], seedDir);
	git(["add", ".gitignore"], seedDir);
	git(["-c", "user.email=seed@test", "-c", "user.name=Seed", "commit", "-m", "publish plugin policy"], seedDir);
	git(["push", bareDir, "main"], seedDir);
	return git(["rev-parse", "main"], seedDir);
}

describe.skipIf(factory === null)("GitEngine merge conflicts (real divergent history over real HTTP)", { timeout: 30_000 }, () => {
	it("preserves local policy files across remote untracking without conflicting or restoring unrelated deletions", async () => {
		const { server, seedDir, bareDir } = await setupSharedRemote("unrelated.md");
		try {
			writePluginFixtures(seedDir);
			git(["push", bareDir, "main"], seedDir);

			const adapter = new MockAdapter();
			const engine = await makeEngine(adapter, makeRealRequestUrl());
			await engine.clone({ url: server.url });

			const localPluginBytes = new Uint8Array([11, 0, 12, 255]);
			const localSettingsBytes = new Uint8Array([21, 0, 22, 254]);
			const localCommunityBytes = new Uint8Array([31, 0, 32]);
			await adapter.writeBinary(".obsidian/plugins/local/main.js", localPluginBytes.buffer);
			await adapter.writeBinary(".obsidian/plugins/settings/data.json", localSettingsBytes.buffer);
			await adapter.writeBinary(".obsidian/community-plugins.json", localCommunityBytes.buffer);
			await adapter.remove("unrelated.md");

			const remoteOid = pushPluginPolicy(seedDir, bareDir);
			await engine.fetch("main");
			const remotePatterns = await engine.remoteManagedPluginPolicyPatterns("main");
			expect(remotePatterns).toEqual([
				".obsidian/community-plugins.json",
				".obsidian/plugins/absent/",
				".obsidian/plugins/local/",
				".obsidian/plugins/settings/data.json",
			]);

			// The note deletion is real local work and should be committed. The
			// modified plugin paths are intentionally left in the working tree by
			// the remote policy, so staging them would create modify/delete merges.
			const localOid = await engine.stageAndCommit("delete unrelated note", remotePatterns);
			expect(localOid).not.toBeNull();
			expect(engine.getIgnoredChangedFiles()).toEqual(expect.arrayContaining([
				".obsidian/community-plugins.json",
				".obsidian/plugins/local/main.js",
				".obsidian/plugins/settings/data.json",
			]));

			const outcome = await engine.mergeUpstream("main");
			expect(outcome.kind).toBe("merged");
			expect(await engine.localRef("main")).not.toBe(localOid);
			expect(await engine.localRef("main")).not.toBe(remoteOid);

			expect(new Uint8Array(await adapter.readBinary(".obsidian/plugins/local/main.js"))).toEqual(localPluginBytes);
			expect(new Uint8Array(await adapter.readBinary(".obsidian/plugins/local/nested/extra.bin"))).toEqual(
				new Uint8Array([9, 8, 0, 7])
			);
			expect(new Uint8Array(await adapter.readBinary(".obsidian/plugins/settings/data.json"))).toEqual(localSettingsBytes);
			expect(await adapter.read(".obsidian/plugins/settings/main.js")).toBe("settings code\n");
			expect(new Uint8Array(await adapter.readBinary(".obsidian/community-plugins.json"))).toEqual(localCommunityBytes);
			expect(await adapter.exists(".obsidian/plugins/absent")).toBe(false);
			expect(await adapter.exists("unrelated.md")).toBe(false);

			await engine.close();
		} finally {
			await server.close();
		}
	});

	it("restores local policy files when a merge's flush fails part-way", async () => {
		const { server, seedDir, bareDir } = await setupSharedRemote("unrelated.md");
		try {
			writePluginFixtures(seedDir);
			git(["push", bareDir, "main"], seedDir);

			const adapter = new MockAdapter();
			const engine = await makeEngine(adapter, makeRealRequestUrl());
			await engine.clone({ url: server.url });
			const localSettingsBytes = new Uint8Array([21, 0, 22, 254]);
			await adapter.writeBinary(".obsidian/plugins/settings/data.json", localSettingsBytes.buffer);

			pushPluginPolicy(seedDir, bareDir);
			pushRemoteChange(seedDir, bareDir, "unrelated.md", "remote\n", "remote edit");
			await engine.fetch("main");
			const patterns = await engine.remoteManagedPluginPolicyPatterns("main");
			expect(await engine.stageAndCommit("nothing to commit", patterns)).toBeNull();
			const head = await engine.localRef("main");

			// The checkout deletes the now-untracked local data.json first, then
			// the disk fills up before the note is written.
			const writeBinary = adapter.writeBinary.bind(adapter);
			adapter.writeBinary = async (path: string, data: ArrayBuffer) => {
				if (path === "unrelated.md") throw new Error("disk full");
				return writeBinary(path, data);
			};
			await expect(engine.mergeUpstream("main")).rejects.toThrow(/disk full/);
			adapter.writeBinary = writeBinary;

			expect(new Uint8Array(await adapter.readBinary(".obsidian/plugins/settings/data.json"))).toEqual(localSettingsBytes);
			expect(await adapter.read("unrelated.md")).toBe("base\n");
			expect(await engine.localRef("main")).toBe(head);

			await engine.close();
		} finally {
			await server.close();
		}
	});

	it("does not restore a policy snapshot when an unrelated merge conflicts", async () => {
		const { server, seedDir, bareDir } = await setupSharedRemote("shared.md");
		try {
			writePluginFixtures(seedDir);
			git(["push", bareDir, "main"], seedDir);

			const adapter = new MockAdapter();
			const engine = await makeEngine(adapter, makeRealRequestUrl());
			await engine.clone({ url: server.url });
			await adapter.write("shared.md", "local shared\n");
			await engine.stageAndCommit("local shared edit");
			await adapter.write(".obsidian/plugins/local/main.js", "unsaved local plugin\n");

			pushRemoteChange(seedDir, bareDir, "shared.md", "remote shared\n", "remote shared edit");
			pushPluginPolicy(seedDir, bareDir);
			await engine.fetch("main");
			const outcome = await engine.mergeUpstream("main");

			expect(outcome.kind).toBe("conflict");
			expect(await adapter.read("shared.md")).toBe("local shared\n");
			expect(await adapter.read(".obsidian/plugins/local/main.js")).toBe("unsaved local plugin\n");

			await engine.close();
		} finally {
			await server.close();
		}
	});

	it("mergeUpstream reports a real conflict and never writes markers into tracked files", async () => {
		const { server, seedDir, bareDir } = await setupSharedRemote("shared.md");
		try {
			const adapter = new MockAdapter();
			const engine = await makeEngine(adapter, makeRealRequestUrl());
			await engine.clone({ url: server.url });

			await adapter.write("shared.md", "local change\n");
			const localOid = await engine.stageAndCommit("local change");
			expect(localOid).not.toBeNull();

			pushRemoteChange(seedDir, bareDir, "shared.md", "remote change\n", "remote change");

			await engine.fetch("main");
			const outcome = await engine.mergeUpstream("main");
			expect(outcome.kind).toBe("conflict");
			if (outcome.kind === "conflict") {
				expect(outcome.files).toEqual(["shared.md"]);
			}

			// The core invariant (see git/engine.ts, mergeUpstream docs): a failed
			// merge must never leave conflict markers in a tracked file. Content
			// and ref must be exactly what they were before the merge attempt.
			expect(await adapter.read("shared.md")).toBe("local change\n");
			expect(await adapter.read("shared.md")).not.toMatch(/<{7}|={7}|>{7}/);
			expect(await engine.localRef("main")).toBe(localOid);

			await engine.close();
		} finally {
			await server.close();
		}
	});

	it("mergeUpstream with autoMergeOverlappingEdits never conflicts, keeping both sides' text", async () => {
		const { server, seedDir, bareDir } = await setupSharedRemote("shared.md");
		try {
			const adapter = new MockAdapter();
			const engine = await makeEngine(adapter, makeRealRequestUrl(), undefined, true);
			await engine.clone({ url: server.url });

			await adapter.write("shared.md", "local change\n");
			await engine.stageAndCommit("local change");

			pushRemoteChange(seedDir, bareDir, "shared.md", "remote change\n", "remote change");

			await engine.fetch("main");
			// Same overlapping-edit setup as the plain-conflict test above, but
			// with the setting on: this must merge cleanly, never report
			// "conflict", and the file must contain BOTH sides' text.
			const outcome = await engine.mergeUpstream("main");
			expect(outcome.kind).toBe("merged");

			const content = await adapter.read("shared.md");
			expect(content).toContain("local change");
			expect(content).toContain("remote change");
			expect(content).not.toMatch(/<{7}|={7}|>{7}/);

			await engine.close();
		} finally {
			await server.close();
		}
	});

	it("hardResetToRemote rewrites the working tree to match the remote branch", async () => {
		const { server, seedDir, bareDir } = await setupSharedRemote("shared.md");
		try {
			const adapter = new MockAdapter();
			const engine = await makeEngine(adapter, makeRealRequestUrl());
			await engine.clone({ url: server.url });

			await adapter.write("shared.md", "local change\n");
			await engine.stageAndCommit("local change");

			const remoteOid = pushRemoteChange(seedDir, bareDir, "shared.md", "remote change\n", "remote change");

			await engine.fetch("main");
			const oid = await engine.hardResetToRemote("main");

			expect(oid).toBe(remoteOid);
			expect(await engine.localRef("main")).toBe(remoteOid);
			expect(await adapter.read("shared.md")).toBe("remote change\n");

			await engine.close();
		} finally {
			await server.close();
		}
	});

	it("conflictFileStats reports a line-count stat for a file changed on both sides", async () => {
		const { server, seedDir, bareDir } = await setupSharedRemote("shared.md");
		try {
			const adapter = new MockAdapter();
			const engine = await makeEngine(adapter, makeRealRequestUrl());
			await engine.clone({ url: server.url });

			await adapter.write("shared.md", "local change\n");
			await engine.stageAndCommit("local change");
			pushRemoteChange(seedDir, bareDir, "shared.md", "remote change\n", "remote change");
			await engine.fetch("main");

			const stats = await engine.conflictFileStats("main", ["shared.md"]);
			expect(stats).toEqual([{ path: "shared.md", localLines: 1, remoteLines: 1, binary: false }]);

			await engine.close();
		} finally {
			await server.close();
		}
	});

	it("conflictFileStats reports null on the side where the file doesn't exist (added on the other side)", async () => {
		const { server, seedDir, bareDir } = await setupSharedRemote("base.md");
		try {
			const adapter = new MockAdapter();
			const engine = await makeEngine(adapter, makeRealRequestUrl());
			await engine.clone({ url: server.url });

			// Local adds a new file the remote never saw.
			await adapter.write("local-only.md", "line one\nline two\n");
			await engine.stageAndCommit("local only");

			// Remote advances base.md instead, so the two histories diverge
			// without ever touching local-only.md.
			pushRemoteChange(seedDir, bareDir, "base.md", "base changed\n", "advance base");
			await engine.fetch("main");

			const stats = await engine.conflictFileStats("main", ["local-only.md"]);
			expect(stats).toEqual([
				{ path: "local-only.md", localLines: 2, remoteLines: null, binary: false },
			]);

			await engine.close();
		} finally {
			await server.close();
		}
	});

	it("conflictFileStats flags a binary (non-UTF-8) blob instead of a line count", async () => {
		const adapter = new MockAdapter();
		const engine = await makeEngine(adapter);
		await engine.initFromExistingVault({ url: "https://example.com/v.git", defaultBranch: "main" });
		await adapter.writeBinary(
			"image.png",
			new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]).buffer
		);
		await engine.stageAndCommit("add binary");

		const stats = await engine.conflictFileStats("main", ["image.png"]);
		expect(stats).toEqual([
			{ path: "image.png", localLines: null, remoteLines: null, binary: true },
		]);

		await engine.close();
	});

	it("conflictFileStats decrypts a real git-crypt-encrypted path via the registered filter before counting lines", async () => {
		// An all-zero key is a technically valid (if insecure) AES-256/HMAC key
		// pair — real WebCrypto encrypt/decrypt round-trips correctly with it,
		// which is all this test needs (a self-consistent real key, not a
		// realistic one).
		const key: GitCryptKeyMaterial = { aesKey: new Uint8Array(32), hmacKey: new Uint8Array(64) };

		const encryptedAdapter = new MockAdapter();
		const encryptedEngine = await makeEngine(encryptedAdapter, noRequestUrl, async () => new Map([["", key]]));
		await encryptedEngine.initFromExistingVault({
			url: "https://example.com/v.git",
			defaultBranch: "main",
		});
		await encryptedAdapter.write("secret.md", "line one\nline two\nline three\n");
		// stagePath (git_index_add_bypath) resolves .gitattributes and runs the
		// registered clean filter on matching paths — the whole point of
		// registering it via syncGitCryptFilter() when the repo is opened/created
		// and a key is configured (see GitEngine's ensureRepo()/clone()/
		// initFromExistingVault()). Real git-crypt-compatible encryption, not a
		// mock: this is `gitcrypt.ts`'s actual encryptBlob under the hood.
		await encryptedAdapter.write(
			".gitattributes",
			"secret.md filter=git-crypt diff=git-crypt\n"
		);
		await encryptedEngine.stageAndCommit("add secret");

		const statsWithKey = await encryptedEngine.conflictFileStats("main", ["secret.md"]);
		expect(statsWithKey).toEqual([
			{ path: "secret.md", localLines: 3, remoteLines: null, binary: false },
		]);
		await encryptedEngine.close();

		// Independent proof the blob is REALLY ciphertext in the ODB (not a
		// no-op filter): open a second engine over the SAME flushed adapter
		// state with NO key configured. Without a key, conflictFileStats reads
		// the raw stored bytes (git-crypt's "\0GITCRYPT\0" magic header contains
		// a NUL byte), which the binary-detection path correctly flags —
		// proving the with-key result above genuinely came from decrypting real
		// ciphertext, not from some code path that happened to skip encryption
		// entirely.
		const noKeyEngine = await makeEngine(encryptedAdapter, noRequestUrl, async () => new Map());
		const statsWithoutKey = await noKeyEngine.conflictFileStats("main", ["secret.md"]);
		expect(statsWithoutKey).toEqual([
			{ path: "secret.md", localLines: null, remoteLines: null, binary: true },
		]);
		await noKeyEngine.close();
	});

	it("conflictFileStats dispatches each path to ITS OWN git-crypt key — a named key alongside the default in the same repo", async () => {
		const defaultKey: GitCryptKeyMaterial = { aesKey: new Uint8Array(32), hmacKey: new Uint8Array(64) };
		const financeKey: GitCryptKeyMaterial = {
			aesKey: new Uint8Array(32).fill(7),
			hmacKey: new Uint8Array(64).fill(9),
		};
		const keys = new Map([
			["", defaultKey],
			["finance", financeKey],
		]);

		const adapter = new MockAdapter();
		const engine = await makeEngine(adapter, noRequestUrl, async () => keys);
		await engine.initFromExistingVault({ url: "https://example.com/v.git", defaultBranch: "main" });
		await adapter.write(
			".gitattributes",
			"default.md filter=git-crypt diff=git-crypt\nfinance.md filter=git-crypt-finance diff=git-crypt-finance\n"
		);
		await adapter.write("default.md", "one\ntwo\n");
		await adapter.write("finance.md", "alpha\nbeta\ngamma\n");
		await engine.stageAndCommit("add default + finance secrets");

		// Both round-trip correctly when read back through their OWN key —
		// proving the path -> keyName -> key material dispatch is real, not
		// just "some" key applied to everything.
		const stats = await engine.conflictFileStats("main", ["default.md", "finance.md"]);
		expect(stats).toEqual([
			{ path: "default.md", localLines: 2, remoteLines: null, binary: false },
			{ path: "finance.md", localLines: 3, remoteLines: null, binary: false },
		]);

		// Key isolation at the GitEngine level: an engine configured with ONLY
		// the default key (no "finance") must NOT be able to read finance.md's
		// content — it falls back to "(binary)" rather than silently trying
		// the wrong key, matching the no-key case above.
		const partialEngine = await makeEngine(adapter, noRequestUrl, async () => new Map([["", defaultKey]]));
		const partialStats = await partialEngine.conflictFileStats("main", ["default.md", "finance.md"]);
		expect(partialStats).toEqual([
			{ path: "default.md", localLines: 2, remoteLines: null, binary: false },
			{ path: "finance.md", localLines: null, remoteLines: null, binary: true },
		]);

		await engine.close();
		await partialEngine.close();
	});
});

// ---------------------------------------------------------------------------
// git-crypt determinism across sync cycles — the ORIGINAL motivating concern
// for this whole libgit2-over-WASM effort ("avoid different git
// tooling showing all files have changed"), proven one level up from where
// it's proven everywhere else in this repo:
//   - gitcrypt.test.ts's "encryptBlob determinism" proves the crypto itself
//     (AES-256-CTR with a content-derived nonce) re-encrypts identically.
//   - tests/libgit2/filter-smoke.test.ts proves one clean+smudge round trip
//     through the compiled native filter, independently verified via a real
//     `git cat-file`.
// Neither proves the thing an actual sync cycle depends on: that
// GitEngine.getChangedFiles()/stageAndCommit() — the exact calls
// SyncOrchestrator makes every cycle — see a clean tree the SECOND time
// around, with no edits in between. If status ever compared raw working-tree
// plaintext against the ciphertext ODB blob without re-running the clean
// filter (or if the filter weren't deterministic), an encrypted file would
// show as perpetually modified and get needlessly re-staged/re-committed on
// every single sync — this is the regression this project would be most
// embarrassing to ship with.
// ---------------------------------------------------------------------------

describe.skipIf(factory === null)(
	"GitEngine git-crypt determinism across sync cycles (the original cross-tool motivating concern)",
	() => {
		it("an encrypted file, once committed, does not show as changed again on the next unmodified sync cycle", async () => {
			// Same real-crypto convention as the conflictFileStats git-crypt test
			// above: an all-zero AES-256/HMAC-SHA1 pair is technically valid,
			// self-consistent key material — real encryptBlob/decryptBlob run
			// underneath via the registered native filter, not a mock.
			const key: GitCryptKeyMaterial = { aesKey: new Uint8Array(32), hmacKey: new Uint8Array(64) };
			const adapter = new MockAdapter();
			const engine = await makeEngine(adapter, noRequestUrl, async () => new Map([["", key]]));

			await engine.initFromExistingVault({
				url: "https://example.com/v.git",
				defaultBranch: "main",
			});
			await adapter.write(".gitattributes", "secret.md filter=git-crypt diff=git-crypt\n");
			await adapter.write("secret.md", "line one\nline two\nline three\n");

			// First sync cycle: both new paths are detected, and committing them
			// really runs the clean filter (secret.md's blob is encrypted going
			// into the index/ODB — already independently verified byte-for-byte
			// elsewhere; this test cares about what happens next).
			const firstChanges = await engine.getChangedFiles();
			expect([...firstChanges].sort((a, b) => a.path.localeCompare(b.path))).toEqual([
				{ path: ".gitattributes", status: "added" },
				{ path: "secret.md", status: "added" },
			]);
			const firstOid = await engine.stageAndCommit("add encrypted secret");
			expect(firstOid).toMatch(/^[0-9a-f]{40}$/);

			// Second sync cycle — no edits made in between. getChangedFiles()
			// re-hydrates the VaultMirror from the adapter and re-runs libgit2
			// status from scratch (same as a real second sync would), so this is
			// a genuine re-check, not a cached answer from the first call.
			const secondChanges = await engine.getChangedFiles();
			expect(secondChanges).toEqual([]);
			expect(await engine.stageAndCommit("no-op sync")).toBeNull();
			expect(await engine.localRef("main")).toBe(firstOid);

			await engine.close();
		});
	}
);

describe.skipIf(factory === null)("GitEngine.testConnection (real HTTP, no repository)", () => {
	it("lists branches from a remote without any local repo", async () => {
		const { server } = await setupSharedRemote("probe.md");
		try {
			const adapter = new MockAdapter();
			const engine = await makeEngine(adapter, makeRealRequestUrl());

			// Deliberately no clone()/initFromExistingVault() — the wizard calls
			// this before the vault is connected to anything, so it must work
			// against a bare adapter with no .git at all.
			const refs = await engine.testConnection(server.url);

			expect(refs.map((r) => r.ref)).toContain("refs/heads/main");
			expect(refs.every((r) => /^[0-9a-f]{40}$/.test(r.oid))).toBe(true);
			expect(await adapter.exists(".git")).toBe(false);

			await engine.close();
		} finally {
			await server.close();
		}
	});

	it("rejects an empty URL before touching the network", async () => {
		const adapter = new MockAdapter();
		// noRequestUrl throws if anything actually dials out.
		const engine = await makeEngine(adapter);
		await expect(engine.testConnection("")).rejects.toThrow(/No remote URL/);
		await engine.close();
	});

	it("surfaces an unreachable remote as an error rather than an empty list", async () => {
		const adapter = new MockAdapter();
		const engine = await makeEngine(adapter, makeRealRequestUrl());
		// Port 1 is reserved and never listening.
		await expect(engine.testConnection("http://127.0.0.1:1/nope.git")).rejects.toThrow();
		await engine.close();
	});
});

/** Each stage-0 entry's path with its size and mtime (ms), from a version 2
 * or 3 `.git/index`. Only what the stat-cache test below needs. */
function readIndexStats(buf: Uint8Array): Map<string, { size: number; mtimeMs: number }> {
	const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
	expect(view.getUint32(0)).toBe(0x44495243); // "DIRC"
	const version = view.getUint32(4);
	expect([2, 3]).toContain(version);
	const out = new Map<string, { size: number; mtimeMs: number }>();
	let pos = 12;
	for (let i = 0; i < view.getUint32(8); i++) {
		const flags = view.getUint16(pos + 60);
		const nameStart = pos + 62 + (version === 3 && (flags & 0x4000) !== 0 ? 2 : 0);
		const nameEnd = buf.indexOf(0, nameStart);
		out.set(new TextDecoder().decode(buf.subarray(nameStart, nameEnd)), {
			mtimeMs: view.getUint32(pos + 8) * 1000 + Math.floor(view.getUint32(pos + 12) / 1e6),
			size: view.getUint32(pos + 36),
		});
		// Entries are NUL-padded to a multiple of 8 bytes.
		pos += Math.floor((nameEnd - pos + 8) / 8) * 8;
	}
	return out;
}

describe.skipIf(factory === null)("GitEngine keeps local edits to tracked files it never commits", { timeout: 30_000 }, () => {
	const IGNORED = [".obsidian/workspace.json"];

	async function setup() {
		const remote = await setupSharedRemote("note.md");
		mkdirSync(join(remote.seedDir, ".obsidian"), { recursive: true });
		pushRemoteChange(remote.seedDir, remote.bareDir, ".obsidian/workspace.json", "{\"v\":0}\n", "track layout");
		const adapter = new MockAdapter();
		const engine = await makeEngine(adapter, makeRealRequestUrl());
		await engine.clone({ url: remote.server.url });
		await adapter.write(".obsidian/workspace.json", "{\"v\":2}\n");
		return { ...remote, adapter, engine };
	}

	it("keeps them across a fast-forward that doesn't touch them", async () => {
		const { server, seedDir, bareDir, adapter, engine } = await setup();
		try {
			expect(await engine.stageAndCommit("sync", IGNORED)).toBeNull();
			pushRemoteChange(seedDir, bareDir, "note.md", "remote\n", "remote");
			await engine.fetch("main");

			expect((await engine.mergeUpstream("main")).kind).toBe("fastforward");
			expect(await adapter.read("note.md")).toBe("remote\n");
			expect(await adapter.read(".obsidian/workspace.json")).toBe("{\"v\":2}\n");

			await engine.close();
		} finally {
			await server.close();
		}
	});

	it("keeps them across a merge that doesn't touch them", async () => {
		const { server, seedDir, bareDir, adapter, engine } = await setup();
		try {
			await adapter.write("local.md", "local\n");
			expect(await engine.stageAndCommit("sync", IGNORED)).not.toBeNull();
			pushRemoteChange(seedDir, bareDir, "note.md", "remote\n", "remote");
			await engine.fetch("main");

			expect((await engine.mergeUpstream("main")).kind).toBe("merged");
			expect(await adapter.read("note.md")).toBe("remote\n");
			expect(await adapter.read("local.md")).toBe("local\n");
			expect(await adapter.read(".obsidian/workspace.json")).toBe("{\"v\":2}\n");
			expect(await engine.stageAndCommit("idle", IGNORED)).toBeNull();

			await engine.close();
		} finally {
			await server.close();
		}
	});

	it("takes the incoming version when the incoming commits change them", async () => {
		const { server, seedDir, bareDir, adapter, engine } = await setup();
		try {
			expect(await engine.stageAndCommit("sync", IGNORED)).toBeNull();
			pushRemoteChange(seedDir, bareDir, ".obsidian/workspace.json", "{\"v\":9}\n", "remote layout");
			await engine.fetch("main");

			expect((await engine.mergeUpstream("main")).kind).toBe("fastforward");
			expect(await adapter.read(".obsidian/workspace.json")).toBe("{\"v\":9}\n");

			await engine.close();
		} finally {
			await server.close();
		}
	});
});

describe.skipIf(factory === null)("GitEngine never overwrites a vault edit it has not read", { timeout: 30_000 }, () => {
	it("refuses a fast-forward that would overwrite a note edited after the change scan, then conflicts on the next sync", async () => {
		const { server, seedDir, bareDir, baseOid } = await setupSharedRemote("shared.md");
		try {
			const adapter = new MockAdapter();
			const engine = await makeEngine(adapter, makeRealRequestUrl());
			await engine.clone({ url: server.url });
			expect(await engine.stageAndCommit("idle")).toBeNull();

			pushRemoteChange(seedDir, bareDir, "shared.md", "remote change\n", "remote change");
			await engine.fetch("main");
			expect(await engine.stageAndCommit("sync")).toBeNull();
			// The user types between the change scan and the merge.
			await adapter.write("shared.md", "typed during sync\n");

			await expect(engine.mergeUpstream("main")).rejects.toBeInstanceOf(VaultMirrorExternalChangeError);
			expect(await adapter.read("shared.md")).toBe("typed during sync\n");
			expect(await engine.localRef("main")).toBe(baseOid);

			// The next sync sees the edit, commits it, and reports a real conflict.
			expect(await engine.stageAndCommit("sync")).not.toBeNull();
			expect((await engine.mergeUpstream("main")).kind).toBe("conflict");
			expect(await adapter.read("shared.md")).toBe("typed during sync\n");

			await engine.close();
		} finally {
			await server.close();
		}
	});

	it("a clone whose flush fails part-way leaves no .git behind", async () => {
		const { server } = await setupSharedRemote("shared.md");
		try {
			const adapter = new MockAdapter();
			const engine = await makeEngine(adapter, makeRealRequestUrl());
			const writeBinary = adapter.writeBinary.bind(adapter);
			adapter.writeBinary = async (path: string, data: ArrayBuffer) => {
				if (path === "shared.md") throw new Error("disk full");
				return writeBinary(path, data);
			};
			await expect(engine.clone({ url: server.url })).rejects.toThrow(/disk full/);
			adapter.writeBinary = writeBinary;

			expect(await adapter.exists(".git")).toBe(false);
			await engine.clone({ url: server.url });
			expect(await adapter.read("shared.md")).toBe("base\n");

			await engine.close();
		} finally {
			await server.close();
		}
	});

	it("a reset that fails before its flush leaves nothing for the next fetch to persist", async () => {
		const { server, seedDir, bareDir, baseOid } = await setupSharedRemote("shared.md");
		try {
			const adapter = new MockAdapter();
			const engine = await makeEngine(adapter, makeRealRequestUrl());
			await engine.clone({ url: server.url });
			await adapter.write("shared.md", "local\n");
			expect(await engine.stageAndCommit("local")).not.toBeNull();
			const localOid = await engine.localRef("main");
			expect(localOid).not.toBe(baseOid);

			pushRemoteChange(seedDir, bareDir, "other.md", "remote\n", "remote");
			await engine.fetch("main");
			const repo = (engine as unknown as { repo: { checkout: (...args: unknown[]) => Promise<void> } }).repo;
			const checkout = repo.checkout.bind(repo);
			repo.checkout = async () => {
				throw new Error("checkout failed");
			};
			await expect(engine.hardResetToRemote("main")).rejects.toThrow(/checkout failed/);
			repo.checkout = checkout;

			await engine.fetch("main");
			expect(await adapter.read(".git/refs/heads/main")).toBe(`${localOid}\n`);
			expect(await engine.localRef("main")).toBe(localOid);

			await engine.close();
		} finally {
			await server.close();
		}
	});

	it("pushes a conflict branch under its own name and parks edits made during the reset on it", async () => {
		const { server, seedDir, bareDir } = await setupSharedRemote("shared.md");
		try {
			git(["config", "http.receivepack", "true"], bareDir);
			const adapter = new MockAdapter();
			const engine = await makeEngine(adapter, makeRealRequestUrl());
			await engine.clone({ url: server.url });
			await adapter.write("shared.md", "local\n");
			expect(await engine.stageAndCommit("local")).not.toBeNull();
			const remoteOid = pushRemoteChange(seedDir, bareDir, "shared.md", "remote\n", "remote");
			await engine.fetch("main");
			expect((await engine.mergeUpstream("main")).kind).toBe("conflict");

			const prCalls: string[] = [];
			const resolver = new ConflictResolver({
				engine: {
					push: (o) => engine.push(o),
					fetch: (b) => engine.fetch(b),
					hardResetToRemote: (b, o) => engine.hardResetToRemote(b, o),
					stageAndCommit: (m, p) => engine.stageAndCommit(m, p),
					remoteManagedPluginPolicyPatterns: (b) => engine.remoteManagedPluginPolicyPatterns(b),
				},
				provider: () => ({
					createPullRequest: async (params) => {
						prCalls.push(params.sourceBranch);
						// The user keeps typing while the pull request is opened.
						await adapter.write("shared.md", "local, then typed meanwhile\n");
						return { url: "https://example.com/pr/1" };
					},
				}),
				getToken: async () => "tok",
				branch: () => "main",
				deviceName: () => "dev",
				platform: "desktop",
				repoPath: () => "owner/repo",
				pauseAutoSync: () => {},
			});
			const result = await resolver.apply("prBranch", ["shared.md"]);
			expect(result.kind).toBe("resolved");

			const refs = git(["for-each-ref", "--format=%(refname)"], bareDir).split("\n");
			const conflictRefs = refs.filter((r) => r.includes("sync-conflict"));
			expect(conflictRefs).toHaveLength(1);
			expect(conflictRefs[0]).toBe(`refs/heads/${prCalls[0]}`);
			const parked = conflictRefs[0];
			// One branch: the edit is parked on top of the local commit.
			expect(git(["show", `${parked}:shared.md`], bareDir)).toBe("local, then typed meanwhile");
			expect(git(["show", `${parked}~1:shared.md`], bareDir)).toBe("local");
			expect(await engine.localRef("main")).toBe(remoteOid);
			expect(await adapter.read("shared.md")).toBe("remote\n");

			await engine.close();
		} finally {
			await server.close();
		}
	});

	it("hardResetToRemote keeps an unsynced edit unless asked to discard it", async () => {
		const { server, seedDir, bareDir } = await setupSharedRemote("shared.md");
		try {
			const adapter = new MockAdapter();
			const engine = await makeEngine(adapter, makeRealRequestUrl());
			await engine.clone({ url: server.url });
			expect(await engine.stageAndCommit("idle")).toBeNull();

			const remoteOid = pushRemoteChange(seedDir, bareDir, "shared.md", "remote change\n", "remote change");
			await engine.fetch("main");
			await adapter.write("shared.md", "never synced\n");

			await expect(engine.hardResetToRemote("main")).rejects.toBeInstanceOf(VaultMirrorExternalChangeError);
			expect(await adapter.read("shared.md")).toBe("never synced\n");

			expect(await engine.hardResetToRemote("main", { discardUnsyncedEdits: true })).toBe(remoteOid);
			expect(await adapter.read("shared.md")).toBe("remote change\n");
			expect(await engine.getChangedFiles()).toEqual([]);

			await engine.close();
		} finally {
			await server.close();
		}
	});

	it("recreates a folder deleted outside git when a merge brings a file back into it", async () => {
		const { server, seedDir, bareDir } = await setupSharedRemote("other.md");
		try {
			mkdirSync(join(seedDir, "dir"));
			writeFileSync(join(seedDir, "dir", "a.md"), "a\n");
			git(["add", "."], seedDir);
			git(["-c", "user.email=seed@test", "-c", "user.name=Seed", "commit", "-m", "dir"], seedDir);
			git(["push", bareDir, "main"], seedDir);

			const adapter = new MockAdapter();
			const engine = await makeEngine(adapter, makeRealRequestUrl());
			await engine.clone({ url: server.url });
			// A status walks the folder, so FS caches a node for it.
			expect(await engine.getChangedFiles()).toEqual([]);

			await adapter.rmdir("dir", true);
			expect(await engine.stageAndCommit("delete dir")).not.toBeNull();
			pushRemoteChange(seedDir, bareDir, "dir/b.md", "b\n", "add b");
			await engine.fetch("main");

			expect((await engine.mergeUpstream("main")).kind).toBe("merged");
			expect(await adapter.read("dir/b.md")).toBe("b\n");
			expect(await adapter.exists("dir/a.md")).toBe(false);

			await engine.close();
		} finally {
			await server.close();
		}
	});

	it("a clone that fails partway can be retried on the same engine", async () => {
		const { server } = await setupSharedRemote("shared.md");
		try {
			let failing = true;
			const realRequestUrl = makeRealRequestUrl();
			const flaky: RequestUrlLike = async (param) => {
				if (failing) throw new Error("simulated network failure");
				return realRequestUrl(param);
			};
			const adapter = new MockAdapter();
			const engine = await makeEngine(adapter, flaky);

			await expect(engine.clone({ url: server.url })).rejects.toThrow(/simulated network failure/);
			expect(await adapter.exists(".git")).toBe(false);

			failing = false;
			await engine.clone({ url: server.url });
			expect(await adapter.read("shared.md")).toBe("base\n");
			expect(await engine.currentBranch()).toBe("main");
			expect(await engine.getChangedFiles()).toEqual([]);

			await engine.close();
		} finally {
			await server.close();
		}
	});
});

describe.skipIf(factory === null)("GitEngine keeps the index stat cache current", { timeout: 30_000 }, () => {
	it("records fresh stats for clean files during status, so an idle sync reads and writes nothing", async () => {
		const { server, seedDir, bareDir } = await setupSharedRemote("one.md");
		try {
			writeFileSync(join(seedDir, "two.md"), "two\n");
			mkdirSync(join(seedDir, "sub"));
			writeFileSync(join(seedDir, "sub", "three.md"), "three\n");
			git(["add", "."], seedDir);
			git(["-c", "user.email=seed@test", "-c", "user.name=Seed", "commit", "-m", "more"], seedDir);
			git(["push", bareDir, "main"], seedDir);

			const adapter = new MockAdapter();
			const engine = await makeEngine(adapter, makeRealRequestUrl());
			await engine.clone({ url: server.url });

			// Checkout recorded the mirror's write times, which the adapter
			// never reports. One status fixes that for every clean file.
			expect(await engine.getChangedFiles()).toEqual([]);
			const index = readIndexStats(new Uint8Array(await adapter.readBinary(".git/index")));
			expect([...index.keys()].sort()).toEqual(["one.md", "sub/three.md", "two.md"]);
			for (const [path, entry] of index) {
				const st = await adapter.stat(path);
				expect({ path, ...entry }).toEqual({ path, size: st!.size, mtimeMs: st!.mtime });
			}

			// The index was just written, so the next refresh re-reads it once.
			// After that an unchanged vault costs stats only.
			expect(await engine.getChangedFiles()).toEqual([]);
			const reads: string[] = [];
			const readBinary = adapter.readBinary.bind(adapter);
			adapter.readBinary = async (path: string) => {
				reads.push(path);
				return readBinary(path);
			};
			adapter.log.length = 0;
			expect(await engine.stageAndCommit("idle")).toBeNull();
			expect(reads).toEqual([]);
			expect(adapter.log).toEqual([]);

			// A same-size edit is still a change.
			await adapter.write("two.md", "TWO\n");
			expect(await engine.getChangedFiles()).toEqual([{ path: "two.md", status: "modified" }]);

			await engine.close();
		} finally {
			await server.close();
		}
	});
});

/** Commits index-only changes to the seed and pushes them, so names that
 * differ only in case stay apart whatever the test machine's filesystem.
 * Each entry maps a path to its new content, or to null to remove it. */
function pushRemoteTree(seedDir: string, bareDir: string, changes: Record<string, string | null>, message: string): void {
	for (const [path, content] of Object.entries(changes)) {
		if (content === null) {
			git(["rm", "--cached", "-q", path], seedDir);
			continue;
		}
		const blob = execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: seedDir, input: content })
			.toString("utf8")
			.trim();
		git(["update-index", "--add", "--cacheinfo", `100644,${blob},${path}`], seedDir);
	}
	git(["-c", "user.email=seed@test", "-c", "user.name=Seed", "commit", "-q", "-m", message], seedDir);
	git(["push", bareDir, "main"], seedDir);
}

describe.skipIf(factory === null)("GitEngine on a case-insensitive filesystem", { timeout: 30_000 }, () => {
	async function setup(files: Record<string, string>) {
		const remote = await setupSharedRemote("note.md");
		pushRemoteTree(remote.seedDir, remote.bareDir, files, "seed");
		const adapter = new CaseInsensitiveAdapter();
		await adapter.mkdir(".obsidian");
		const engine = await makeEngine(adapter, makeRealRequestUrl());
		await engine.clone({ url: remote.server.url });
		return { ...remote, adapter, engine };
	}

	it("applies a folder rename that only changes case, and doesn't commit it back", async () => {
		const { server, seedDir, bareDir, adapter, engine } = await setup({ "Notes/a.md": "alpha\n" });
		try {
			expect(await adapter.read("Notes/a.md")).toBe("alpha\n");
			pushRemoteTree(seedDir, bareDir, { "Notes/a.md": null, "notes/a.md": "alpha\n" }, "lowercase folder");
			await engine.fetch("main");

			expect((await engine.mergeUpstream("main")).kind).toBe("fastforward");
			expect(adapter.folders.has("notes")).toBe(true);
			expect(adapter.folders.has("Notes")).toBe(false);
			expect([...adapter.files.keys()]).toContain("notes/a.md");
			expect(await engine.stageAndCommit("idle", [])).toBeNull();

			await engine.close();
		} finally {
			await server.close();
		}
	});

	it("refuses an incoming file whose name differs only in case, until one is renamed", async () => {
		const { server, seedDir, bareDir, adapter, engine } = await setup({ "Foo.md": "local\n" });
		try {
			pushRemoteTree(seedDir, bareDir, { "foo.md": "incoming\n" }, "add foo");
			await engine.fetch("main");

			for (let attempt = 0; attempt < 2; attempt++) {
				const err = await engine.mergeUpstream("main").catch((e: unknown) => e);
				expect(err).toBeInstanceOf(VaultMirrorCaseCollisionError);
				expect((err as Error).message).toContain('"Foo.md" and "foo.md"');
				expect(await adapter.read("Foo.md")).toBe("local\n");
				expect(await engine.stageAndCommit("idle", [])).toBeNull();
			}

			// The user renames their copy; the next sync goes through.
			await adapter.write("Bar.md", "local\n");
			await adapter.remove("Foo.md");
			expect(await engine.stageAndCommit("rename", [])).not.toBeNull();
			expect((await engine.mergeUpstream("main")).kind).toBe("merged");
			expect(await adapter.read("Bar.md")).toBe("local\n");
			expect(await adapter.read("foo.md")).toBe("incoming\n");
			expect(adapter.files.has("Foo.md")).toBe(false);

			await engine.close();
		} finally {
			await server.close();
		}
	});

	it("keeps one conflict branch and pull request while the reset keeps failing", async () => {
		const { server, seedDir, bareDir, adapter, engine } = await setup({ "Foo.md": "one\n" });
		try {
			git(["config", "http.receivepack", "true"], bareDir);
			await adapter.write("note.md", "local\n");
			expect(await engine.stageAndCommit("local", [])).not.toBeNull();
			// The remote edits the same note and gains a name this device can't hold.
			pushRemoteTree(seedDir, bareDir, { "note.md": "remote\n", "foo.md": "two\n" }, "remote");

			const prCalls: string[] = [];
			let parked: ParkedConflict | null = null;
			let clock = new Date(2026, 6, 19, 14, 0, 0).getTime();
			const resolver = new ConflictResolver({
				engine: {
					push: (o) => engine.push(o),
					fetch: (b) => engine.fetch(b),
					hardResetToRemote: (b, o) => engine.hardResetToRemote(b, o),
					stageAndCommit: (m, p) => engine.stageAndCommit(m, p),
					remoteManagedPluginPolicyPatterns: (b) => engine.remoteManagedPluginPolicyPatterns(b),
					localRef: (b) => engine.localRef(b),
					remoteTrackingRef: (b) => engine.remoteTrackingRef(b),
					isAncestor: (a, d) => engine.isAncestor(a, d),
					listRemoteRef: (b) => engine.listRemoteRef(b),
				},
				provider: () => ({
					createPullRequest: async (params) => {
						prCalls.push(params.sourceBranch);
						return { url: "https://example.com/pr/1" };
					},
				}),
				getToken: async () => "tok",
				branch: () => "main",
				deviceName: () => "dev",
				repoPath: () => "owner/repo",
				pauseAutoSync: () => {},
				now: () => new Date((clock += 60_000)),
				parked: {
					get: () => parked,
					set: async (value) => {
						parked = value;
					},
				},
			});
			const sync = async () => {
				await engine.fetch("main");
				expect((await engine.mergeUpstream("main")).kind).toBe("conflict");
				return resolver.apply("prBranch", ["note.md"]);
			};
			const conflictRefs = () =>
				git(["for-each-ref", "--format=%(refname)"], bareDir).split("\n").filter((r) => r.includes("sync-conflict"));

			await expect(sync()).rejects.toBeInstanceOf(VaultMirrorCaseCollisionError);
			await expect(sync()).rejects.toBeInstanceOf(VaultMirrorCaseCollisionError);
			expect(conflictRefs()).toEqual([`refs/heads/${prCalls[0]}`]);
			expect(prCalls).toHaveLength(1);

			// Another device renames the clashing file; the next sync converges.
			pushRemoteTree(seedDir, bareDir, { "foo.md": null, "foo2.md": "two\n" }, "rename");
			const result = await sync();
			expect(result).toMatchObject({ kind: "resolved", branch: prCalls[0], prUrl: "https://example.com/pr/1" });
			expect(prCalls).toHaveLength(1);
			expect(conflictRefs()).toHaveLength(1);
			expect(git(["show", `${conflictRefs()[0]}:note.md`], bareDir)).toBe("local");
			expect(await adapter.read("note.md")).toBe("remote\n");
			expect(await adapter.read("foo2.md")).toBe("two\n");
			expect(parked).toBeNull();

			await engine.close();
		} finally {
			await server.close();
		}
	});
});
