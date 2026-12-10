/**
 * Conflict strategies (see DESIGN.md "Conflict strategies").
 *
 * The invariant across all strategies: local commits are never lost without
 * an explicit user decision. `prBranch` parks them on a pushed remote
 * branch before the vault converges to upstream; `discardLocal` requires
 * the caller to have confirmed with the user; `keepLocal` changes nothing.
 */

import type { ForgeProvider } from "../auth/providers";
import { VaultMirrorExternalChangeError } from "../git/libgit2/fs-backend";
import { formatSyncCommitMessage } from "./commit-message";

export type ConflictStrategyName = "prBranch" | "discardLocal" | "keepLocal";

export const DEFAULT_CONFLICT_STRATEGY: ConflictStrategyName = "prBranch";

// ---------------------------------------------------------------------------
// Naming (pure)
// ---------------------------------------------------------------------------

function pad(n: number): string {
	return n < 10 ? `0${n}` : String(n);
}

/** Local time, filesystem/ref-safe: "20260719-142305". */
export function formatConflictTimestamp(d: Date): string {
	return (
		`${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}` +
		`-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
	);
}

/** Strip anything that is not valid in a git ref component. */
function sanitizeRefComponent(name: string): string {
	const cleaned = name
		.replace(/[^A-Za-z0-9._-]+/g, "-")
		.replace(/^[.-]+|[.-]+$/g, "");
	return cleaned.length > 0 ? cleaned : "device";
}

export function conflictBranchName(deviceName: string, when: Date): string {
	return `sync-conflict/${sanitizeRefComponent(deviceName)}-${formatConflictTimestamp(when)}`;
}

/**
 * Default device name: platform label + random 4-char suffix. Generated
 * once by the caller and persisted in settings (the suffix keeps two
 * devices of the same kind from colliding on branch names).
 */
export function generateDeviceName(
	isMobile: boolean,
	random: () => number = Math.random
): string {
	const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
	let suffix = "";
	for (let i = 0; i < 4; i++) {
		const idx = Math.min(alphabet.length - 1, Math.floor(random() * alphabet.length));
		suffix += alphabet[idx];
	}
	return `${isMobile ? "mobile" : "desktop"}-${suffix}`;
}

// ---------------------------------------------------------------------------
// Resolver
// ---------------------------------------------------------------------------

/** Structural subset of GitEngine the strategies need. */
export interface ConflictEngine {
	push(options?: { ref?: string; remoteRef?: string; force?: boolean }): Promise<unknown>;
	fetch(branch: string): Promise<unknown>;
	hardResetToRemote(branch: string, opts?: { discardUnsyncedEdits?: boolean }): Promise<string>;
	/** Commits whatever changed since the last commit; see `prBranch`. */
	stageAndCommit?(message: string, additionalIgnorePatterns?: readonly string[]): Promise<string | null>;
	remoteManagedPluginPolicyPatterns?(branch: string): Promise<string[]>;
	/** For reusing a parked branch; see `ConflictResolverOptions.parked`. */
	localRef?(branch: string): Promise<string | null>;
	remoteTrackingRef?(branch: string): Promise<string | null>;
	isAncestor?(ancestor: string, descendant: string): Promise<boolean>;
	/** The branch's tip on the server, or null when it doesn't exist there. */
	listRemoteRef?(branch: string): Promise<{ oid: string } | null>;
}

/** A conflict branch `prBranch` pushed whose reset to the remote has not
 * succeeded yet, so the vault still holds its commits. */
export interface ParkedConflict {
	/** The synced branch the conflict was against. */
	baseBranch: string;
	conflictBranch: string;
	/** The commit pushed to `conflictBranch`. */
	oid: string;
	prUrl?: string;
}

/** How many times `prBranch` parks edits made during conflict handling on
 * the same branch before giving up and leaving the sync in error. */
const MAX_PARK_ATTEMPTS = 3;

export type ConflictResult =
	| {
			kind: "resolved";
			message: string;
			/** Set when a PR/MR was created. */
			prUrl?: string;
			/** Conflict branch name, when one was pushed. */
			branch?: string;
			/** True when the branch was pushed but PR creation failed/unavailable. */
			degraded?: boolean;
	  }
	| { kind: "manual"; message: string };

export interface ConflictResolverOptions {
	engine: ConflictEngine;
	provider: () => Pick<ForgeProvider, "createPullRequest"> | null;
	getToken: () => Promise<string | null>;
	branch: () => string;
	deviceName: () => string;
	/** For the commit message of edits parked during conflict handling. */
	platform?: string;
	repoPath: () => string;
	/** keepLocal pauses auto-sync via this hook. */
	pauseAutoSync: () => void;
	now?: () => Date;
	/**
	 * Where `prBranch` remembers a conflict branch until the vault has been
	 * reset to the remote. When the reset fails (a name the filesystem can't
	 * hold, an I/O error), the vault keeps its local commits and the next sync
	 * conflicts again. With this, that sync adds to the same branch and pull
	 * request instead of opening another one each time.
	 */
	parked?: {
		get(): ParkedConflict | null;
		set(value: ParkedConflict | null): Promise<void>;
	};
}

/** Shared cap on how many conflicting files are listed in UI/PR text. */
export const MAX_CONFLICT_FILES_SHOWN = 20;

function formatFileList(files: string[], limit = MAX_CONFLICT_FILES_SHOWN): string {
	if (files.length === 0) return "(file list unavailable)";
	const shown = files.slice(0, limit).map((f) => `- ${f}`);
	if (files.length > limit) shown.push(`- …and ${files.length - limit} more`);
	return shown.join("\n");
}

export class ConflictResolver {
	constructor(private readonly opts: ConflictResolverOptions) {}

	async apply(strategy: ConflictStrategyName, files: string[]): Promise<ConflictResult> {
		switch (strategy) {
			case "prBranch":
				return this.prBranch(files);
			case "discardLocal": {
				// Caller is responsible for having confirmed with the user. Fetch
				// first so the reset target is the CURRENT remote, not whatever
				// stale tracking ref is left over from the last sync — the user
				// may have taken time to decide while the modal was open.
				const branch = this.opts.branch();
				await this.opts.engine.fetch(branch);
				await this.opts.engine.hardResetToRemote(branch, { discardUnsyncedEdits: true });
				return {
					kind: "resolved",
					message: "Local changes discarded — the vault now matches the remote.",
				};
			}
			case "keepLocal":
				this.opts.pauseAutoSync();
				return {
					kind: "manual",
					message:
						"Auto-sync paused with your local changes kept. Resolve the " +
						"conflict later from the status bar or command palette.",
				};
		}
	}

	private async prBranch(files: string[]): Promise<ConflictResult> {
		const branch = this.opts.branch();
		const device = this.opts.deviceName();
		const when = (this.opts.now ?? (() => new Date()))();
		const head = (await this.opts.engine.localRef?.(branch)) ?? null;
		let previous = await this.reusableParkedConflict(branch, head);
		let conflictBranch = previous?.conflictBranch ?? conflictBranchName(device, when);

		// Push FIRST: once local commits exist on the remote branch, nothing
		// below can lose data. If this throws, the orchestrator lands in the
		// error state with the vault untouched. Pushing to a remembered branch
		// is a fast-forward, since the vault's commits build on what was
		// pushed there, unless someone has since moved it (a host's "update
		// branch" button, say). Then a new branch is used.
		try {
			// A bare branch name: the engine builds `refs/heads/...` itself.
			await this.opts.engine.push({ ref: branch, remoteRef: conflictBranch });
		} catch (err) {
			if (previous === null) throw err;
			previous = null;
			conflictBranch = conflictBranchName(device, when);
			await this.opts.engine.push({ ref: branch, remoteRef: conflictBranch });
		}

		let prUrl: string | undefined;
		let degradedReason: string | null;
		if (previous?.prUrl !== undefined) {
			// Its pull request already shows the new commits.
			prUrl = previous.prUrl;
			degradedReason = null;
		} else {
			({ prUrl, degradedReason } = await this.openPullRequest(branch, conflictBranch, device, when, files));
		}

		// Converge the vault to upstream — fetch first since time may have
		// passed while the PR was being created, then reset to the current
		// remote. Local work is safe on the remote branch regardless of
		// whether the PR was created.
		if (head !== null) {
			await this.opts.parked?.set({ baseBranch: branch, conflictBranch, oid: head, prUrl });
		}
		await this.opts.engine.fetch(branch);
		await this.resetAfterParking(branch, conflictBranch, device);
		await this.opts.parked?.set(null);

		if (prUrl !== undefined && previous?.prUrl !== undefined) {
			return {
				kind: "resolved",
				message:
					`Conflicting changes were added to branch '${conflictBranch}' and its open ` +
					`pull request. The vault now follows the remote.`,
				prUrl,
				branch: conflictBranch,
			};
		}
		if (prUrl !== undefined) {
			return {
				kind: "resolved",
				message:
					`Conflicting changes moved to branch '${conflictBranch}' and a ` +
					`pull request was opened. The vault now follows the remote.`,
				prUrl,
				branch: conflictBranch,
			};
		}
		return {
			kind: "resolved",
			message:
				`Conflicting changes were pushed to branch '${conflictBranch}', but a ` +
				`pull request could not be created (${degradedReason ?? "unknown"}). ` +
				`Open a PR/MR for that branch manually to merge them back.`,
			branch: conflictBranch,
			degraded: true,
		};
	}

	private async openPullRequest(
		branch: string,
		conflictBranch: string,
		device: string,
		when: Date,
		files: string[]
	): Promise<{ prUrl?: string; degradedReason: string | null }> {
		let prUrl: string | undefined;
		let degradedReason: string | null = null;
		try {
			const provider = this.opts.provider();
			const token = await this.opts.getToken();
			if (provider === null) {
				degradedReason = "no provider configured";
			} else if (token === null) {
				degradedReason = "no access token available";
			} else {
				const pr = await provider.createPullRequest(
					{
						repoPath: this.opts.repoPath(),
						sourceBranch: conflictBranch,
						targetBranch: branch,
						title: `Vault sync conflict from ${device}`,
						body:
							`Automatic conflict branch created by Halyard Sync on ` +
							`${device} at ${when.toISOString()}.\n\n` +
							`Conflicting files:\n${formatFileList(files)}\n\n` +
							`Merge this branch to keep those changes; close it to drop them.`,
					},
					token
				);
				if (pr === null) {
					degradedReason = "this git host cannot create pull requests";
				} else {
					prUrl = pr.url;
				}
			}
		} catch (err) {
			degradedReason = err instanceof Error ? err.message : String(err);
		}
		return { prUrl, degradedReason };
	}

	/**
	 * The remembered conflict branch, if this conflict is a repeat of it: same
	 * branch, the vault's commits still build on what was pushed there, the
	 * remote has not taken those commits in since (a merged pull request), and
	 * the branch is still on the server as it was left (not deleted, which
	 * hosts do on merging or closing a pull request, and not moved by anyone
	 * else). A pull request closed with its branch kept can't be told apart.
	 */
	private async reusableParkedConflict(branch: string, head: string | null): Promise<ParkedConflict | null> {
		const previous = this.opts.parked?.get() ?? null;
		const engine = this.opts.engine;
		if (previous === null || head === null || engine.isAncestor === undefined || engine.listRemoteRef === undefined) {
			return null;
		}
		if (previous.baseBranch !== branch || !(await engine.isAncestor(previous.oid, head))) return null;
		const remote = (await engine.remoteTrackingRef?.(branch)) ?? null;
		if (remote !== null && (await engine.isAncestor(previous.oid, remote))) return null;
		let tip: { oid: string } | null;
		try {
			tip = await engine.listRemoteRef(previous.conflictBranch);
		} catch {
			return null;
		}
		if (tip === null || !(await engine.isAncestor(previous.oid, tip.oid))) return null;
		return previous;
	}

	/**
	 * Resets the vault to the remote once its commits are on `conflictBranch`.
	 * The reset refuses to overwrite an edit made after the sync read the
	 * vault (most often the user still typing in the conflicted note). Such
	 * an edit is on no branch yet, so it is committed and pushed to the same
	 * conflict branch and the reset is tried again. Without this, every sync
	 * while the user kept typing would park another branch and open another
	 * pull request.
	 */
	private async resetAfterParking(branch: string, conflictBranch: string, device: string): Promise<void> {
		const engine = this.opts.engine;
		for (let attempt = 1; ; attempt++) {
			try {
				await engine.hardResetToRemote(branch);
				return;
			} catch (err) {
				if (
					!(err instanceof VaultMirrorExternalChangeError) ||
					attempt >= MAX_PARK_ATTEMPTS ||
					engine.stageAndCommit === undefined
				) {
					throw err;
				}
				const patterns = (await engine.remoteManagedPluginPolicyPatterns?.(branch)) ?? [];
				const when = (this.opts.now ?? (() => new Date()))().toISOString();
				await engine.stageAndCommit(formatSyncCommitMessage(when, this.opts.platform ?? "unknown", device), patterns);
				await engine.push({ ref: branch, remoteRef: conflictBranch });
			}
		}
	}
}
