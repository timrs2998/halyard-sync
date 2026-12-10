import { describe, expect, it } from "vitest";
import {
	conflictBranchName,
	ConflictResolver,
	formatConflictTimestamp,
	generateDeviceName,
	type ConflictResolverOptions,
	type ParkedConflict,
} from "../src/sync/conflicts";
import { VaultMirrorExternalChangeError } from "../src/git/libgit2/fs-backend";

const WHEN = new Date(2026, 6, 19, 14, 23, 5); // 2026-07-19 14:23:05 local

describe("conflict branch naming", () => {
	it("formats the timestamp as yyyyMMdd-HHmmss", () => {
		expect(formatConflictTimestamp(WHEN)).toBe("20260719-142305");
	});

	it("builds sync-conflict/{device}-{timestamp}", () => {
		expect(conflictBranchName("desktop-a1b2", WHEN)).toBe(
			"sync-conflict/desktop-a1b2-20260719-142305"
		);
	});

	it("sanitizes ref-hostile characters in the device name", () => {
		expect(conflictBranchName("Tim's Laptop~^:?", WHEN)).toBe(
			"sync-conflict/Tim-s-Laptop-20260719-142305"
		);
		expect(conflictBranchName("...", WHEN)).toBe(
			"sync-conflict/device-20260719-142305"
		);
	});
});

describe("generateDeviceName", () => {
	it("prefixes by platform and appends a 4-char suffix", () => {
		expect(generateDeviceName(false, () => 0)).toBe("desktop-aaaa");
		expect(generateDeviceName(true, () => 0)).toBe("mobile-aaaa");
		expect(generateDeviceName(false, () => 0.9999)).toMatch(/^desktop-[a-z0-9]{4}$/);
	});
});

interface ResolverHarness {
	resolver: ConflictResolver;
	pushes: Array<{ ref?: string; remoteRef?: string; force?: boolean }>;
	fetches: string[];
	resets: string[];
	/** Combined call order, to assert fetch happens before reset. */
	calls: string[];
	prCalls: Array<{ repoPath: string; sourceBranch: string; targetBranch: string }>;
	paused: boolean[];
}

function makeResolver(overrides?: {
	prResult?: { url: string } | null | Error;
	token?: string | null;
	failPush?: boolean;
}): ResolverHarness {
	const harness: ResolverHarness = {
		resolver: undefined as unknown as ConflictResolver,
		pushes: [],
		fetches: [],
		resets: [],
		calls: [],
		prCalls: [],
		paused: [],
	};
	const options: ConflictResolverOptions = {
		engine: {
			push: async (opts) => {
				if (overrides?.failPush === true) throw new Error("push rejected");
				harness.pushes.push(opts ?? {});
				harness.calls.push("push");
				return {};
			},
			fetch: async (branch) => {
				harness.fetches.push(branch);
				harness.calls.push("fetch");
				return {};
			},
			hardResetToRemote: async (branch) => {
				harness.resets.push(branch);
				harness.calls.push("reset");
				return "reset-oid";
			},
		},
		provider: () => ({
			createPullRequest: async (params) => {
				harness.prCalls.push({
					repoPath: params.repoPath,
					sourceBranch: params.sourceBranch,
					targetBranch: params.targetBranch,
				});
				const result = overrides?.prResult;
				if (result instanceof Error) throw result;
				if (result === undefined) return { url: "https://example.com/pr/1" };
				return result;
			},
		}),
		getToken: async () => (overrides?.token === undefined ? "tok" : overrides.token),
		branch: () => "main",
		deviceName: () => "desktop-a1b2",
		repoPath: () => "owner/repo",
		pauseAutoSync: () => harness.paused.push(true),
		now: () => WHEN,
	};
	harness.resolver = new ConflictResolver(options);
	return harness;
}

describe("ConflictResolver prBranch", () => {
	it("pushes the conflict branch, opens a PR, then fetches and hard-resets", async () => {
		const h = makeResolver();
		const result = await h.resolver.apply("prBranch", ["a.md"]);

		expect(h.pushes).toEqual([
			{
				ref: "main",
				remoteRef: "sync-conflict/desktop-a1b2-20260719-142305",
			},
		]);
		expect(h.prCalls).toEqual([
			{
				repoPath: "owner/repo",
				sourceBranch: "sync-conflict/desktop-a1b2-20260719-142305",
				targetBranch: "main",
			},
		]);
		expect(h.fetches).toEqual(["main"]);
		expect(h.resets).toEqual(["main"]);
		// Fetch must happen after the PR dance but before the final reset, so
		// the reset target reflects the current remote rather than a stale
		// tracking ref.
		expect(h.calls).toEqual(["push", "fetch", "reset"]);
		expect(result.kind).toBe("resolved");
		if (result.kind === "resolved") {
			expect(result.prUrl).toBe("https://example.com/pr/1");
			expect(result.branch).toBe("sync-conflict/desktop-a1b2-20260719-142305");
			expect(result.degraded).toBeUndefined();
		}
	});

	it("degrades but still converges when PR creation fails", async () => {
		const h = makeResolver({ prResult: new Error("403 insufficient scope") });
		const result = await h.resolver.apply("prBranch", ["a.md"]);

		expect(h.pushes).toHaveLength(1); // branch was pushed — data is safe
		expect(h.fetches).toEqual(["main"]); // still fetches before the reset
		expect(h.resets).toEqual(["main"]);
		expect(result.kind).toBe("resolved");
		if (result.kind === "resolved") {
			expect(result.degraded).toBe(true);
			expect(result.prUrl).toBeUndefined();
			expect(result.message).toContain("403 insufficient scope");
			expect(result.message).toContain("sync-conflict/desktop-a1b2-20260719-142305");
		}
	});

	it("degrades when the provider cannot create PRs (generic host)", async () => {
		const h = makeResolver({ prResult: null });
		const result = await h.resolver.apply("prBranch", []);
		expect(result.kind).toBe("resolved");
		if (result.kind === "resolved") expect(result.degraded).toBe(true);
		expect(h.resets).toEqual(["main"]);
	});

	it("degrades when no token is available", async () => {
		const h = makeResolver({ token: null });
		const result = await h.resolver.apply("prBranch", []);
		expect(h.prCalls).toHaveLength(0);
		if (result.kind === "resolved") expect(result.degraded).toBe(true);
	});

	it("propagates a failed branch push without touching the vault", async () => {
		const h = makeResolver({ failPush: true });
		await expect(h.resolver.apply("prBranch", ["a.md"])).rejects.toThrow(
			"push rejected"
		);
		expect(h.fetches).toHaveLength(0); // never even reached the fetch
		expect(h.resets).toHaveLength(0); // never lose local commits
	});

	it("parks edits made during conflict handling on the same branch instead of opening another", async () => {
		const h = makeResolver();
		const commits: string[] = [];
		let refusals = 1;
		const engine = (h.resolver as unknown as { opts: ConflictResolverOptions }).opts.engine;
		const reset = engine.hardResetToRemote.bind(engine);
		engine.hardResetToRemote = async (branch, opts) => {
			if (refusals-- > 0) throw new VaultMirrorExternalChangeError(["a.md"]);
			return reset(branch, opts);
		};
		engine.stageAndCommit = async (message) => {
			commits.push(message);
			return "later-oid";
		};

		const result = await h.resolver.apply("prBranch", ["a.md"]);

		expect(result.kind).toBe("resolved");
		expect(commits).toHaveLength(1);
		const branch = "sync-conflict/desktop-a1b2-20260719-142305";
		expect(h.pushes.map((p) => p.remoteRef)).toEqual([branch, branch]);
		expect(h.prCalls).toHaveLength(1);
		expect(h.resets).toEqual(["main"]);
	});

	it("gives up after a bounded number of refused resets", async () => {
		const h = makeResolver();
		const engine = (h.resolver as unknown as { opts: ConflictResolverOptions }).opts.engine;
		engine.hardResetToRemote = async () => {
			throw new VaultMirrorExternalChangeError(["a.md"]);
		};
		engine.stageAndCommit = async () => "later-oid";

		await expect(h.resolver.apply("prBranch", ["a.md"])).rejects.toBeInstanceOf(VaultMirrorExternalChangeError);
		expect(h.pushes.length).toBeLessThanOrEqual(3);
		expect(h.prCalls).toHaveLength(1);
	});

	describe("when the reset fails after the branch was pushed", () => {
		/** Commits as child -> parent, so `isAncestor` can walk them. */
		function withHistory(h: ResolverHarness, parents: Record<string, string>) {
			const engine = (h.resolver as unknown as { opts: ConflictResolverOptions }).opts;
			const state = { head: "h1", remote: "r1" as string | null, failReset: true, now: WHEN };
			let parked: ParkedConflict | null = null;
			const serverBranches = new Map<string, string>();
			const push = engine.engine.push.bind(engine.engine);
			engine.engine.push = async (o) => {
				const result = await push(o);
				if (o?.remoteRef !== undefined) serverBranches.set(o.remoteRef, state.head);
				return result;
			};
			engine.engine.listRemoteRef = async (name) => {
				const oid = serverBranches.get(name);
				return oid === undefined ? null : { oid };
			};
			engine.engine.localRef = async () => state.head;
			engine.engine.remoteTrackingRef = async () => state.remote;
			engine.engine.isAncestor = async (ancestor, descendant) => {
				for (let c: string | undefined = descendant; c !== undefined; c = parents[c]) {
					if (c === ancestor) return true;
				}
				return false;
			};
			const reset = engine.engine.hardResetToRemote.bind(engine.engine);
			engine.engine.hardResetToRemote = async (branch, opts) => {
				if (state.failReset) throw new Error("names differ only in capitalization");
				return reset(branch, opts);
			};
			engine.parked = {
				get: () => parked,
				set: async (value) => {
					parked = value;
				},
			};
			engine.now = () => state.now;
			return { state, parked: () => parked, serverBranches };
		}

		const FIRST = "sync-conflict/desktop-a1b2-20260719-142305";
		const LATER = new Date(2026, 6, 19, 15, 0, 0);

		it("adds to the same branch and pull request on the next conflict", async () => {
			const h = makeResolver();
			const { state, parked } = withHistory(h, { h2: "h1" });

			await expect(h.resolver.apply("prBranch", ["a.md"])).rejects.toThrow(/capitalization/);
			expect(parked()).toEqual({ baseBranch: "main", conflictBranch: FIRST, oid: "h1", prUrl: "https://example.com/pr/1" });

			// The user fixes the cause; their fix is committed on top.
			state.head = "h2";
			state.now = LATER;
			state.failReset = false;
			const result = await h.resolver.apply("prBranch", ["a.md"]);

			expect(h.pushes.map((p) => p.remoteRef)).toEqual([FIRST, FIRST]);
			expect(h.prCalls).toHaveLength(1);
			expect(result).toMatchObject({ kind: "resolved", branch: FIRST, prUrl: "https://example.com/pr/1" });
			if (result.kind === "resolved") expect(result.message).toMatch(/added to branch .* its open pull request/);
			expect(parked()).toBeNull();
		});

		it("keeps reusing it while the reset keeps failing", async () => {
			const h = makeResolver();
			const { state } = withHistory(h, {});
			for (let i = 0; i < 3; i++) {
				state.now = new Date(WHEN.getTime() + i * 60_000);
				await expect(h.resolver.apply("prBranch", ["a.md"])).rejects.toThrow();
			}
			expect(h.pushes.map((p) => p.remoteRef)).toEqual([FIRST, FIRST, FIRST]);
			expect(h.prCalls).toHaveLength(1);
		});

		it("tries again to open a pull request when the first attempt couldn't", async () => {
			const h = makeResolver({ prResult: new Error("rate limited") });
			const { state } = withHistory(h, {});
			await expect(h.resolver.apply("prBranch", ["a.md"])).rejects.toThrow();
			const opts = (h.resolver as unknown as { opts: ConflictResolverOptions }).opts;
			opts.provider = () => ({
				createPullRequest: async (params) => {
					h.prCalls.push({ repoPath: params.repoPath, sourceBranch: params.sourceBranch, targetBranch: params.targetBranch });
					return { url: "https://example.com/pr/2" };
				},
			});
			state.failReset = false;
			state.now = LATER;
			const result = await h.resolver.apply("prBranch", ["a.md"]);

			expect(h.prCalls.map((c) => c.sourceBranch)).toEqual([FIRST, FIRST]);
			expect(result).toMatchObject({ kind: "resolved", branch: FIRST, prUrl: "https://example.com/pr/2" });
		});

		it("opens a new branch when the remembered one is gone from the server", async () => {
			const h = makeResolver();
			const { state, serverBranches } = withHistory(h, { h2: "h1" });
			await expect(h.resolver.apply("prBranch", ["a.md"])).rejects.toThrow();
			serverBranches.delete(FIRST); // the pull request was closed and its branch deleted
			state.head = "h2";
			state.now = LATER;
			state.failReset = false;
			const result = await h.resolver.apply("prBranch", ["a.md"]);

			expect(h.prCalls).toHaveLength(2);
			expect(result).toMatchObject({ kind: "resolved", branch: "sync-conflict/desktop-a1b2-20260719-150000" });
		});

		it("opens a new branch when someone else moved the remembered one", async () => {
			const h = makeResolver();
			const { state, serverBranches } = withHistory(h, { h2: "h1" });
			await expect(h.resolver.apply("prBranch", ["a.md"])).rejects.toThrow();
			serverBranches.set(FIRST, "someone-elses-commit");
			state.head = "h2";
			state.now = LATER;
			state.failReset = false;
			await h.resolver.apply("prBranch", ["a.md"]);

			expect(h.prCalls).toHaveLength(2);
		});

		it("opens a new branch once the parked commits reached the remote", async () => {
			const h = makeResolver();
			const { state } = withHistory(h, { r2: "h1", h2: "h1" });
			await expect(h.resolver.apply("prBranch", ["a.md"])).rejects.toThrow();
			state.remote = "r2"; // the pull request was merged
			state.head = "h2";
			state.now = LATER;
			state.failReset = false;
			await h.resolver.apply("prBranch", ["b.md"]);

			expect(h.pushes.map((p) => p.remoteRef)).toEqual([FIRST, "sync-conflict/desktop-a1b2-20260719-150000"]);
			expect(h.prCalls).toHaveLength(2);
		});

		it("opens a new branch when the vault no longer builds on the parked commits", async () => {
			const h = makeResolver();
			const { state } = withHistory(h, {});
			await expect(h.resolver.apply("prBranch", ["a.md"])).rejects.toThrow();
			state.head = "unrelated";
			state.now = LATER;
			state.failReset = false;
			await h.resolver.apply("prBranch", ["a.md"]);

			expect(h.prCalls).toHaveLength(2);
		});

		it("opens a new branch when the remembered one can't be pushed to", async () => {
			const h = makeResolver();
			const { state } = withHistory(h, { h2: "h1" });
			await expect(h.resolver.apply("prBranch", ["a.md"])).rejects.toThrow();
			const opts = (h.resolver as unknown as { opts: ConflictResolverOptions }).opts;
			const push = opts.engine.push.bind(opts.engine);
			opts.engine.push = async (o) => {
				// Someone moved the branch on the host: not a fast-forward.
				if (o?.remoteRef === FIRST) throw new Error("non-fast-forward");
				return push(o);
			};
			state.head = "h2";
			state.now = LATER;
			state.failReset = false;
			const result = await h.resolver.apply("prBranch", ["a.md"]);

			const second = "sync-conflict/desktop-a1b2-20260719-150000";
			expect(h.pushes.map((p) => p.remoteRef)).toEqual([FIRST, second]);
			expect(h.prCalls.map((c) => c.sourceBranch)).toEqual([FIRST, second]);
			expect(result).toMatchObject({ kind: "resolved", branch: second });
		});

		it("opens a new branch for a conflict on another branch", async () => {
			const h = makeResolver();
			const { state } = withHistory(h, {});
			await expect(h.resolver.apply("prBranch", ["a.md"])).rejects.toThrow();
			const opts = (h.resolver as unknown as { opts: ConflictResolverOptions }).opts;
			opts.branch = () => "notes";
			state.now = LATER;
			state.failReset = false;
			await h.resolver.apply("prBranch", ["a.md"]);

			expect(h.prCalls.map((c) => c.targetBranch)).toEqual(["main", "notes"]);
		});
	});
});

describe("ConflictResolver other strategies", () => {
	it("discardLocal fetches before hard-resetting to the remote", async () => {
		const h = makeResolver();
		const result = await h.resolver.apply("discardLocal", ["a.md"]);
		expect(h.fetches).toEqual(["main"]);
		expect(h.resets).toEqual(["main"]);
		// Fetch must happen before the reset so it targets the current remote,
		// not a stale tracking ref from whenever the vault last synced.
		expect(h.calls).toEqual(["fetch", "reset"]);
		expect(h.pushes).toHaveLength(0);
		expect(result.kind).toBe("resolved");
	});

	it("keepLocal pauses auto-sync and stays manual", async () => {
		const h = makeResolver();
		const result = await h.resolver.apply("keepLocal", ["a.md"]);
		expect(h.paused).toEqual([true]);
		expect(h.resets).toHaveLength(0);
		expect(h.pushes).toHaveLength(0);
		expect(result.kind).toBe("manual");
	});
});
