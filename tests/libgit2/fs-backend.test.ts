import { describe, expect, it, vi } from "vitest";
import {
	VaultMirror,
	VaultMirrorCaseCollisionError,
	VaultMirrorError,
	VaultMirrorExternalChangeError,
} from "../../src/git/libgit2/fs-backend";
import { CaseInsensitiveAdapter } from "../helpers/case-insensitive-adapter";
import { MockAdapter } from "../helpers/mock-adapter";

describe("VaultMirror path normalization", () => {
	it("treats root, '/', '.' consistently via toAdapterPath", () => {
		const mirror = new VaultMirror();
		mirror.writeFile("/a.txt", new Uint8Array([1]));
		expect(mirror.readdir("/")).toEqual(["a.txt"]);
		expect(mirror.readdir(".")).toEqual(["a.txt"]);
		expect(mirror.readdir("")).toEqual(["a.txt"]);
	});

	it("collapses backslashes and dot segments", () => {
		const mirror = new VaultMirror();
		mirror.writeFile("notes\\a.md", new Uint8Array([1]));
		expect(mirror.has("notes/a.md")).toBe(true);
		expect(mirror.has("notes//./a.md")).toBe(true);
	});
});

describe("VaultMirror writes", () => {
	it("writeFile implicitly creates parent directories", () => {
		const mirror = new VaultMirror();
		mirror.writeFile("deep/nested/f.bin", new Uint8Array([1, 2, 3]));
		expect(mirror.has("deep")).toBe(true);
		expect(mirror.has("deep/nested")).toBe(true);
		expect(mirror.stat("deep").isDirectory).toBe(true);
		expect([...mirror.readFile("deep/nested/f.bin")]).toEqual([1, 2, 3]);
	});

	it("copies the input buffer (mutating the caller's array afterward has no effect)", () => {
		const mirror = new VaultMirror();
		const data = new Uint8Array([9, 9]);
		mirror.writeFile("f.bin", data);
		data[0] = 0;
		expect([...mirror.readFile("f.bin")]).toEqual([9, 9]);
	});

	it("throws EISDIR when writing over an existing directory", () => {
		const mirror = new VaultMirror();
		mirror.mkdir("dir");
		expect(() => mirror.writeFile("dir", new Uint8Array(0))).toThrow(VaultMirrorError);
		try {
			mirror.writeFile("dir", new Uint8Array(0));
		} catch (err) {
			expect((err as VaultMirrorError).code).toBe("EISDIR");
		}
	});
});

describe("VaultMirror mkdir", () => {
	it("tolerates an existing directory", () => {
		const mirror = new VaultMirror();
		mirror.mkdir("dir");
		expect(() => mirror.mkdir("dir")).not.toThrow();
	});

	it("throws EEXIST when the path is a file", () => {
		const mirror = new VaultMirror();
		mirror.writeFile("a.txt", new Uint8Array(0));
		expect(() => mirror.mkdir("a.txt")).toThrow(
			expect.objectContaining({ code: "EEXIST" })
		);
	});
});

describe("VaultMirror unlink/rmdir", () => {
	it("removes a file", () => {
		const mirror = new VaultMirror();
		mirror.writeFile("a.txt", new Uint8Array(0));
		mirror.unlink("a.txt");
		expect(mirror.has("a.txt")).toBe(false);
	});

	it("throws ENOENT unlinking a missing file", () => {
		const mirror = new VaultMirror();
		expect(() => mirror.unlink("nope")).toThrow(
			expect.objectContaining({ code: "ENOENT" })
		);
	});

	it("throws EISDIR unlinking a directory", () => {
		const mirror = new VaultMirror();
		mirror.mkdir("dir");
		expect(() => mirror.unlink("dir")).toThrow(
			expect.objectContaining({ code: "EISDIR" })
		);
	});

	it("removes an empty directory", () => {
		const mirror = new VaultMirror();
		mirror.mkdir("dir");
		mirror.rmdir("dir");
		expect(mirror.has("dir")).toBe(false);
	});

	it("throws ENOTEMPTY for a non-empty directory", () => {
		const mirror = new VaultMirror();
		mirror.writeFile("dir/f.txt", new Uint8Array(0));
		expect(() => mirror.rmdir("dir")).toThrow(
			expect.objectContaining({ code: "ENOTEMPTY" })
		);
	});

	it("throws ENOTDIR when rmdir targets a file", () => {
		const mirror = new VaultMirror();
		mirror.writeFile("a.txt", new Uint8Array(0));
		expect(() => mirror.rmdir("a.txt")).toThrow(
			expect.objectContaining({ code: "ENOTDIR" })
		);
	});
});

describe("VaultMirror rename", () => {
	it("moves a file to a new path, creating parents", () => {
		const mirror = new VaultMirror();
		mirror.writeFile("a.txt", new Uint8Array([7]));
		mirror.rename("a.txt", "sub/b.txt");
		expect(mirror.has("a.txt")).toBe(false);
		expect([...mirror.readFile("sub/b.txt")]).toEqual([7]);
	});

	it("throws ENOENT renaming a missing path", () => {
		const mirror = new VaultMirror();
		expect(() => mirror.rename("nope", "x")).toThrow(
			expect.objectContaining({ code: "ENOENT" })
		);
	});
});

describe("VaultMirror readdir", () => {
	it("lists only direct children, not nested descendants", () => {
		const mirror = new VaultMirror();
		mirror.writeFile("a/b/c.txt", new Uint8Array(0));
		mirror.writeFile("a/d.txt", new Uint8Array(0));
		expect(mirror.readdir("a").sort()).toEqual(["b", "d.txt"]);
	});

	it("throws ENOENT for a missing directory", () => {
		const mirror = new VaultMirror();
		expect(() => mirror.readdir("missing")).toThrow(
			expect.objectContaining({ code: "ENOENT" })
		);
	});
});

describe("VaultMirror symlink surface", () => {
	it("symlink and readlink both throw ENOSYS", () => {
		const mirror = new VaultMirror();
		expect(() => mirror.symlink("target", "link")).toThrow(
			expect.objectContaining({ code: "ENOSYS" })
		);
		expect(() => mirror.readlink("link")).toThrow(
			expect.objectContaining({ code: "ENOSYS" })
		);
	});
});

describe("VaultMirror <-> DataAdapterLike hydrate/flush", () => {
	it("hydrateAll mirrors an adapter's whole tree, including nested folders", async () => {
		const adapter = new MockAdapter();
		await adapter.mkdir(".git/objects");
		await adapter.write(".git/HEAD", "ref: refs/heads/main");
		await adapter.write("note.md", "hello");

		const mirror = new VaultMirror();
		await mirror.hydrateAll(adapter);

		expect(mirror.has(".git/objects")).toBe(true);
		expect(mirror.stat(".git/objects").isDirectory).toBe(true);
		expect(new TextDecoder().decode(mirror.readFile(".git/HEAD"))).toBe(
			"ref: refs/heads/main"
		);
		expect(new TextDecoder().decode(mirror.readFile("note.md"))).toBe("hello");
	});

	it("hydrateFile picks up mtime/ctime from adapter.stat", async () => {
		const adapter = new MockAdapter();
		await adapter.write("a.txt", "x");
		const mirror = new VaultMirror();
		await mirror.hydrateFile(adapter, "a.txt");
		const st = mirror.stat("a.txt");
		// MockAdapter.stat() always reports ctime 1000 / mtime 2000.
		expect(st.ctimeMs).toBe(1000);
		expect(st.mtimeMs).toBe(2000);
	});

	it("flush writes only dirty files back to the adapter", async () => {
		const adapter = new MockAdapter();
		await adapter.write("a.txt", "original");
		const mirror = new VaultMirror();
		await mirror.hydrateAll(adapter);

		// Not modified after hydration -> flush should not rewrite it.
		await mirror.flush(adapter);
		expect(adapter.log.filter((entry) => entry[0] === "writeBinary")).toHaveLength(0);

		mirror.writeFile("a.txt", new TextEncoder().encode("changed"));
		mirror.writeFile("new/b.txt", new TextEncoder().encode("new file"));
		await mirror.flush(adapter);

		expect(await adapter.read("a.txt")).toBe("changed");
		expect(await adapter.read("new/b.txt")).toBe("new file");
	});

	it("flush removes files deleted in the mirror from the adapter", async () => {
		const adapter = new MockAdapter();
		await adapter.write("a.txt", "x");
		await adapter.write("b.txt", "y");
		const mirror = new VaultMirror();
		await mirror.hydrateAll(adapter);

		mirror.unlink("a.txt");
		await mirror.flush(adapter);

		expect(adapter.files.has("a.txt")).toBe(false);
		expect(adapter.files.has("b.txt")).toBe(true);
	});

	it("round-trips through a fresh mirror after flush", async () => {
		const adapter = new MockAdapter();
		const mirror = new VaultMirror();
		mirror.writeFile("sub/deep/file.md", new TextEncoder().encode("content"));
		await mirror.flush(adapter);

		const mirror2 = new VaultMirror();
		await mirror2.hydrateAll(adapter);
		expect(new TextDecoder().decode(mirror2.readFile("sub/deep/file.md"))).toBe(
			"content"
		);
	});

	it("yields to the event loop periodically during a large hydrate, without losing any files", async () => {
		const adapter = new MockAdapter();
		for (let i = 0; i < 450; i++) {
			await adapter.write(`note-${i}.md`, "x");
		}
		const mirror = new VaultMirror();

		vi.useFakeTimers();
		try {
			const setTimeoutSpy = vi.spyOn(window, "setTimeout");
			const hydrate = mirror.hydrateAll(adapter);
			await vi.runAllTimersAsync();
			await hydrate;
			// 450 files, yielding every 200 -> real timer-based yields at
			// file #200 and #400 (the other 448 calls take the "resolve
			// immediately" branch and never touch setTimeout at all).
			expect(setTimeoutSpy).toHaveBeenCalledTimes(2);
		} finally {
			vi.useRealTimers();
		}

		expect(mirror.readdir("").filter((n) => n.startsWith("note-"))).toHaveLength(450);
	});

	it("yields to the event loop periodically during a large flush", async () => {
		const adapter = new MockAdapter();
		const mirror = new VaultMirror();
		for (let i = 0; i < 450; i++) {
			mirror.writeFile(`note-${i}.md`, new TextEncoder().encode("x"));
		}

		vi.useFakeTimers();
		try {
			const setTimeoutSpy = vi.spyOn(window, "setTimeout");
			const flush = mirror.flush(adapter);
			await vi.runAllTimersAsync();
			await flush;
			expect(setTimeoutSpy).toHaveBeenCalled();
		} finally {
			vi.useRealTimers();
		}

		expect(adapter.files.size).toBe(450);
	});
});

/** Counts adapter reads, so a test can tell a re-read from a kept entry. */
function countReads(adapter: MockAdapter): { paths: string[] } {
	const reads = { paths: [] as string[] };
	const readBinary = adapter.readBinary.bind(adapter);
	adapter.readBinary = async (path: string) => {
		reads.paths.push(path);
		return readBinary(path);
	};
	return reads;
}

async function seededAdapter(): Promise<MockAdapter> {
	const adapter = new MockAdapter();
	await adapter.mkdir("notes/sub");
	await adapter.mkdir(".git/refs");
	await adapter.write("a.md", "alpha");
	await adapter.write("notes/b.md", "bravo");
	await adapter.write("notes/sub/c.md", "charlie");
	await adapter.write(".git/HEAD", "ref: refs/heads/main\n");
	return adapter;
}

function snapshot(mirror: VaultMirror, dir = ""): Record<string, string | null> {
	const out: Record<string, string | null> = {};
	for (const name of mirror.readdir(dir).sort()) {
		const path = dir === "" ? name : `${dir}/${name}`;
		if (mirror.stat(path).isDirectory) {
			out[`${path}/`] = null;
			Object.assign(out, snapshot(mirror, path));
		} else {
			out[path] = new TextDecoder().decode(mirror.readFile(path));
		}
	}
	return out;
}

describe("VaultMirror.refresh", () => {
	it("re-reads only files whose stat changed", async () => {
		const adapter = await seededAdapter();
		const mirror = new VaultMirror();
		await mirror.hydrateAll(adapter);
		const reads = countReads(adapter);

		await adapter.write("notes/b.md", "BRAVO"); // same size, new mtime
		await adapter.write("a.md", "alpha, longer");
		await adapter.write("new.md", "new");
		const result = await mirror.refresh(adapter);

		expect(reads.paths.sort()).toEqual(["a.md", "new.md", "notes/b.md"]);
		expect(result).toEqual({ read: 3, kept: 2, removed: 0 });
		expect(new TextDecoder().decode(mirror.readFile("notes/b.md"))).toBe("BRAVO");
	});

	it("drops files and folders deleted from the adapter", async () => {
		const adapter = await seededAdapter();
		const mirror = new VaultMirror();
		await mirror.hydrateAll(adapter);

		await adapter.rmdir("notes/sub", true);
		await adapter.remove("a.md");
		const result = await mirror.refresh(adapter);

		expect(mirror.has("a.md")).toBe(false);
		expect(mirror.has("notes/sub")).toBe(false);
		expect(mirror.has("notes/sub/c.md")).toBe(false);
		expect(mirror.has("notes/b.md")).toBe(true);
		expect(result.removed).toBe(3);
	});

	it("throws away unflushed work, as reset() + hydrateAll() did", async () => {
		const adapter = await seededAdapter();
		const mirror = new VaultMirror();
		await mirror.hydrateAll(adapter);

		mirror.writeFile("a.md", new TextEncoder().encode("dirty"));
		mirror.writeFile("only-in-mirror.md", new TextEncoder().encode("x"));
		mirror.unlink("notes/b.md");
		await mirror.refresh(adapter);

		expect(new TextDecoder().decode(mirror.readFile("a.md"))).toBe("alpha");
		expect(mirror.has("only-in-mirror.md")).toBe(false);
		expect(mirror.has("notes/b.md")).toBe(true);
		// Nothing is left to flush: the pending deletion is forgotten too.
		adapter.log.length = 0;
		await mirror.flush(adapter);
		expect(adapter.log.filter(([op]) => op !== "mkdir")).toEqual([]);
		expect(adapter.files.has("notes/b.md")).toBe(true);
	});

	it("leaves the mirror exactly as a fresh hydrate would", async () => {
		const adapter = await seededAdapter();
		const mirror = new VaultMirror();
		await mirror.hydrateAll(adapter);

		mirror.writeFile("scratch/x.md", new TextEncoder().encode("x"));
		await adapter.write("notes/b.md", "changed");
		await adapter.rmdir("notes/sub", true);
		await adapter.mkdir("fresh");
		await adapter.write("fresh/d.md", "delta");
		await mirror.refresh(adapter);

		const fresh = new VaultMirror();
		await fresh.hydrateAll(adapter);
		expect(snapshot(mirror)).toEqual(snapshot(fresh));
	});

	it("limits itself to a subtree when given one", async () => {
		const adapter = await seededAdapter();
		const mirror = new VaultMirror();
		await mirror.hydrateAll(adapter);
		mirror.writeFile("a.md", new TextEncoder().encode("dirty, outside the subtree"));

		await adapter.remove("notes/sub/c.md");
		await mirror.refresh(adapter, "notes");

		expect(mirror.has("notes/sub/c.md")).toBe(false);
		expect(new TextDecoder().decode(mirror.readFile("a.md"))).toBe("dirty, outside the subtree");
	});

	it("re-reads a recently modified file even when its stat is unchanged", async () => {
		// A file modified within the racy window could be edited again in the
		// same mtime tick at the same size. Its stat proves nothing.
		const adapter = await seededAdapter();
		const recent = Date.now();
		adapter.mtimes.set("a.md", recent);
		const mirror = new VaultMirror();
		await mirror.hydrateAll(adapter);

		adapter.files.set("a.md", new TextEncoder().encode("ALPHA")); // same size, same mtime
		await mirror.refresh(adapter);

		expect(new TextDecoder().decode(mirror.readFile("a.md"))).toBe("ALPHA");
	});

	it("re-reads a file it just flushed, since that stat is recent by definition", async () => {
		const adapter = await seededAdapter();
		const mirror = new VaultMirror();
		await mirror.hydrateAll(adapter);
		mirror.writeFile("a.md", new TextEncoder().encode("ALPHA"));
		await mirror.flush(adapter);
		const reads = countReads(adapter);

		await mirror.refresh(adapter);
		expect(reads.paths).toEqual(["a.md"]);
		reads.paths.length = 0;
		await mirror.refresh(adapter);
		expect(reads.paths).toEqual([]);
	});

	it("notices a ctime change even when size and mtime match", async () => {
		const adapter = await seededAdapter();
		const mirror = new VaultMirror();
		await mirror.hydrateAll(adapter);

		const stat = adapter.stat.bind(adapter);
		adapter.files.set("a.md", new TextEncoder().encode("ALPHA"));
		adapter.stat = async (path: string) => {
			const st = await stat(path);
			return path === "a.md" && st !== null ? { ...st, ctime: st.ctime + 1 } : st;
		};
		await mirror.refresh(adapter);

		expect(new TextDecoder().decode(mirror.readFile("a.md"))).toBe("ALPHA");
	});
});

describe("VaultMirror.flush external-change guard", () => {
	it("refuses to overwrite a file edited on the adapter since it was read, and writes nothing", async () => {
		const adapter = await seededAdapter();
		const mirror = new VaultMirror();
		await mirror.hydrateAll(adapter);

		mirror.writeFile("a.md", new TextEncoder().encode("from git"));
		mirror.writeFile(".git/HEAD", new TextEncoder().encode("ref: refs/heads/other\n"));
		mirror.writeFile("untouched.md", new TextEncoder().encode("new"));
		await adapter.write("a.md", "user edit");
		adapter.log.length = 0;

		const err = await mirror.flush(adapter).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(VaultMirrorExternalChangeError);
		expect((err as VaultMirrorExternalChangeError).paths).toEqual(["a.md"]);
		expect(adapter.log).toEqual([]);
		expect(await adapter.read("a.md")).toBe("user edit");
		expect(await adapter.read(".git/HEAD")).toBe("ref: refs/heads/main\n");
		expect(adapter.files.has("untouched.md")).toBe(false);
	});

	it("catches a same-size edit through the mtime", async () => {
		const adapter = await seededAdapter();
		const mirror = new VaultMirror();
		await mirror.hydrateAll(adapter);
		mirror.writeFile("a.md", new TextEncoder().encode("gitty"));
		await adapter.write("a.md", "ALPHA");

		await expect(mirror.flush(adapter)).rejects.toBeInstanceOf(VaultMirrorExternalChangeError);
	});

	it("refuses to delete a file edited on the adapter since it was read", async () => {
		const adapter = await seededAdapter();
		const mirror = new VaultMirror();
		await mirror.hydrateAll(adapter);
		mirror.unlink("notes/b.md");
		await adapter.write("notes/b.md", "edited");

		await expect(mirror.flush(adapter)).rejects.toBeInstanceOf(VaultMirrorExternalChangeError);
		expect(await adapter.read("notes/b.md")).toBe("edited");
	});

	it("refuses to overwrite a file created on the adapter after the mirror was read", async () => {
		const adapter = await seededAdapter();
		const mirror = new VaultMirror();
		await mirror.hydrateAll(adapter);
		mirror.writeFile("new.md", new TextEncoder().encode("from git"));
		await adapter.write("new.md", "created by the user");

		await expect(mirror.flush(adapter)).rejects.toBeInstanceOf(VaultMirrorExternalChangeError);
		expect(await adapter.read("new.md")).toBe("created by the user");
	});

	it("still writes over a file deleted on the adapter: there is nothing to lose", async () => {
		const adapter = await seededAdapter();
		const mirror = new VaultMirror();
		await mirror.hydrateAll(adapter);
		mirror.writeFile("a.md", new TextEncoder().encode("from git"));
		await adapter.remove("a.md");

		await mirror.flush(adapter);
		expect(await adapter.read("a.md")).toBe("from git");
	});

	it("does not guard .git internals", async () => {
		const adapter = await seededAdapter();
		const mirror = new VaultMirror();
		await mirror.hydrateAll(adapter);
		mirror.writeFile(".git/HEAD", new TextEncoder().encode("ref: refs/heads/other\n"));
		await adapter.write(".git/HEAD", "ref: refs/heads/elsewhere\n");

		await mirror.flush(adapter);
		expect(await adapter.read(".git/HEAD")).toBe("ref: refs/heads/other\n");
	});

	it("compares later flushes against what it wrote, not what it first read", async () => {
		const adapter = await seededAdapter();
		const mirror = new VaultMirror();
		await mirror.hydrateAll(adapter);
		mirror.writeFile("a.md", new TextEncoder().encode("one"));
		await mirror.flush(adapter);
		mirror.writeFile("a.md", new TextEncoder().encode("two"));
		await mirror.flush(adapter);
		expect(await adapter.read("a.md")).toBe("two");
	});

	it("is cleared by reset(): a fresh read sets a fresh baseline", async () => {
		const adapter = await seededAdapter();
		const mirror = new VaultMirror();
		await mirror.hydrateAll(adapter);
		await adapter.write("a.md", "user edit");
		await mirror.refresh(adapter);
		mirror.writeFile("a.md", new TextEncoder().encode("from git"));

		await mirror.flush(adapter);
		expect(await adapter.read("a.md")).toBe("from git");
	});

	it("accepts a case-only rename on a case-insensitive filesystem", async () => {
		const adapter = new CaseInsensitiveAdapter();
		await adapter.write("Note.md", "body");
		const mirror = new VaultMirror();
		await mirror.hydrateAll(adapter);

		mirror.unlink("Note.md");
		mirror.writeFile("note.md", new TextEncoder().encode("body"));
		await mirror.flush(adapter);

		expect([...adapter.files.keys()]).toEqual(["note.md"]);
	});

	it("still refuses a case-only rename when the old file was edited", async () => {
		const adapter = new CaseInsensitiveAdapter();
		await adapter.write("Note.md", "body");
		const mirror = new VaultMirror();
		await mirror.hydrateAll(adapter);

		mirror.unlink("Note.md");
		mirror.writeFile("note.md", new TextEncoder().encode("body"));
		await adapter.write("Note.md", "edited body");

		await expect(mirror.flush(adapter)).rejects.toBeInstanceOf(VaultMirrorExternalChangeError);
		expect(await adapter.read("Note.md")).toBe("edited body");
	});

	it("writes the working tree before refs, so a failure part-way leaves HEAD where it was", async () => {
		const adapter = await seededAdapter();
		await adapter.mkdir(".git/objects/ab");
		const mirror = new VaultMirror();
		await mirror.hydrateAll(adapter);
		mirror.writeFile(".git/HEAD", new TextEncoder().encode("ref: refs/heads/new\n"));
		mirror.writeFile(".git/index", new TextEncoder().encode("index"));
		mirror.writeFile(".git/objects/ab/cdef", new TextEncoder().encode("object"));
		mirror.writeFile("a.md", new TextEncoder().encode("git a"));
		mirror.writeFile("notes/b.md", new TextEncoder().encode("git b"));
		const writeBinary = adapter.writeBinary.bind(adapter);
		const order: string[] = [];
		adapter.writeBinary = async (path: string, data: ArrayBuffer) => {
			order.push(path);
			if (path === "notes/b.md") throw new Error("disk full");
			await writeBinary(path, data);
		};

		await expect(mirror.flush(adapter)).rejects.toThrow(/disk full/);
		expect(order[0]).toBe(".git/objects/ab/cdef");
		expect(await adapter.read(".git/HEAD")).toBe("ref: refs/heads/main\n");
		expect(adapter.files.has(".git/index")).toBe(false);
	});

	it("compares bytes when a recent file's stat is unchanged", async () => {
		const adapter = await seededAdapter();
		adapter.mtimes.set("a.md", Date.now());
		const mirror = new VaultMirror();
		await mirror.hydrateAll(adapter);
		mirror.writeFile("a.md", new TextEncoder().encode("gitty"));
		// Same size, same mtime tick: only the bytes differ.
		adapter.files.set("a.md", new TextEncoder().encode("ALPHA"));

		await expect(mirror.flush(adapter)).rejects.toBeInstanceOf(VaultMirrorExternalChangeError);
		expect(await adapter.read("a.md")).toBe("ALPHA");
	});
});

describe("VaultMirror.flush cost", () => {
	it("makes no adapter calls when nothing changed", async () => {
		const adapter = await seededAdapter();
		const mirror = new VaultMirror();
		await mirror.hydrateAll(adapter);
		const calls: string[] = [];
		for (const name of ["exists", "mkdir", "stat", "list", "readBinary", "writeBinary", "remove"] as const) {
			const original = (adapter[name] as (...args: unknown[]) => unknown).bind(adapter);
			(adapter as unknown as Record<string, unknown>)[name] = (...args: unknown[]) => {
				calls.push(name);
				return original(...args);
			};
		}

		await mirror.flush(adapter);

		expect(calls).toEqual([]);
	});

	it("still creates an empty directory made since the last flush", async () => {
		const adapter = await seededAdapter();
		const mirror = new VaultMirror();
		await mirror.hydrateAll(adapter);
		mirror.mkdir(".git/objects/pack");

		await mirror.flush(adapter);

		expect(await adapter.exists(".git/objects/pack")).toBe(true);
	});
});

describe("VaultMirror.refresh failure part-way", () => {
	it("has already dropped unflushed work, so a later flush cannot persist it", async () => {
		const adapter = await seededAdapter();
		const mirror = new VaultMirror();
		await mirror.hydrateAll(adapter);
		mirror.writeFile("refused.md", new TextEncoder().encode("from a refused operation"));
		mirror.unlink("notes/b.md");
		await adapter.write("a.md", "changed, so refresh re-reads it");
		const readBinary = adapter.readBinary.bind(adapter);
		adapter.readBinary = async (path: string) => {
			if (path === "a.md") throw new Error("EBUSY");
			return readBinary(path);
		};

		await expect(mirror.refresh(adapter)).rejects.toThrow(/EBUSY/);
		adapter.readBinary = readBinary;
		await mirror.flush(adapter);

		expect(adapter.files.has("refused.md")).toBe(false);
		expect(await adapter.read("notes/b.md")).toBe("bravo");
	});
});

const bytes = (text: string) => new TextEncoder().encode(text);

describe("VaultMirror names that differ only in case", () => {
	it("refuses an incoming file next to a local one that differs only in case, and says why", async () => {
		const adapter = new CaseInsensitiveAdapter();
		await adapter.write("Foo.md", "local");
		const mirror = new VaultMirror();
		await mirror.hydrateAll(adapter);
		mirror.writeFile("foo.md", bytes("incoming"));
		adapter.log = [];

		const err = await mirror.flush(adapter).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(VaultMirrorCaseCollisionError);
		expect((err as Error).message).toContain('"Foo.md" and "foo.md"');
		expect((err as Error).message).toMatch(/capitalization/);
		expect(await adapter.read("Foo.md")).toBe("local");
		expect(adapter.log).toEqual([]);
	});

	it("keeps both on a case-sensitive filesystem", async () => {
		const adapter = new MockAdapter();
		await adapter.write("Foo.md", "local");
		const mirror = new VaultMirror();
		await mirror.hydrateAll(adapter);
		mirror.writeFile("foo.md", bytes("incoming"));

		await mirror.flush(adapter);
		expect(await adapter.read("Foo.md")).toBe("local");
		expect(await adapter.read("foo.md")).toBe("incoming");
	});

	it("refuses two new files that differ only in case when the filesystem ignores case", async () => {
		const adapter = new CaseInsensitiveAdapter();
		await adapter.mkdir(".obsidian");
		const mirror = new VaultMirror();
		await mirror.hydrateAll(adapter);
		mirror.writeFile("Foo.md", bytes("one"));
		mirror.writeFile("foo.md", bytes("two"));

		await expect(mirror.flush(adapter)).rejects.toBeInstanceOf(VaultMirrorCaseCollisionError);
		expect(adapter.files.size).toBe(0);
	});

	it("writes two new files that differ only in case when the filesystem keeps case", async () => {
		const adapter = new MockAdapter();
		await adapter.mkdir(".obsidian");
		const mirror = new VaultMirror();
		await mirror.hydrateAll(adapter);
		mirror.writeFile("Foo.md", bytes("one"));
		mirror.writeFile("foo.md", bytes("two"));

		await mirror.flush(adapter);
		expect([...adapter.files.keys()].sort()).toEqual(["Foo.md", "foo.md"]);
	});

	it("renames a folder whose name changed only in case", async () => {
		const adapter = new CaseInsensitiveAdapter();
		await adapter.mkdir("Notes/Sub");
		await adapter.write("Notes/Sub/a.md", "alpha");
		const mirror = new VaultMirror();
		await mirror.hydrateAll(adapter);
		// What a checkout does: remove the old files and their emptied folders,
		// then write the new ones.
		mirror.unlink("Notes/Sub/a.md");
		mirror.rmdir("Notes/Sub");
		mirror.rmdir("Notes");
		mirror.writeFile("notes/sub/a.md", bytes("alpha"));

		await mirror.flush(adapter);
		expect([...adapter.files.keys()]).toEqual(["notes/sub/a.md"]);
		expect([...adapter.folders].sort()).toEqual(["notes", "notes/sub"]);
		await mirror.refresh(adapter);
		expect(mirror.readdir("")).toEqual(["notes"]);
	});

	it("refuses a folder case rename while the old folder still holds a file", async () => {
		const adapter = new CaseInsensitiveAdapter();
		await adapter.mkdir("Notes");
		await adapter.write("Notes/a.md", "alpha");
		await adapter.write("Notes/b.md", "bravo");
		const mirror = new VaultMirror();
		await mirror.hydrateAll(adapter);
		mirror.unlink("Notes/a.md");
		mirror.writeFile("notes/a.md", bytes("alpha"));

		const err = await mirror.flush(adapter).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(VaultMirrorCaseCollisionError);
		expect((err as VaultMirrorCaseCollisionError).groups).toEqual([["Notes", "notes"]]);
		expect((err as VaultMirrorCaseCollisionError).leftoverFolders).toEqual(["Notes"]);
		expect((err as Error).message).toMatch(/Rename the folder to "notes" or move those files out/);
		expect(await adapter.read("Notes/a.md")).toBe("alpha");
	});

	it("probes case with a plain ASCII name, not one whose case mapping changes its length", async () => {
		const adapter = new CaseInsensitiveAdapter();
		await adapter.write("Straße.md", "street");
		await adapter.write("Note.md", "note");
		const mirror = new VaultMirror();
		await mirror.hydrateAll(adapter);
		mirror.writeFile("Foo.md", bytes("one"));
		mirror.writeFile("foo.md", bytes("two"));

		await expect(mirror.flush(adapter)).rejects.toBeInstanceOf(VaultMirrorCaseCollisionError);
		expect(adapter.files.has("Foo.md")).toBe(false);
	});

	it("stops before moving HEAD when a file lands in the old-case folder during the flush window", async () => {
		const adapter = new CaseInsensitiveAdapter();
		await adapter.mkdir("Notes");
		await adapter.mkdir(".git");
		await adapter.write("Notes/a.md", "alpha");
		await adapter.write(".git/HEAD", "old");
		const mirror = new VaultMirror();
		await mirror.hydrateAll(adapter);
		mirror.unlink("Notes/a.md");
		mirror.rmdir("Notes");
		mirror.writeFile("notes/a.md", bytes("alpha"));
		mirror.writeFile(".git/HEAD", bytes("new"));
		await adapter.write("Notes/typed.md", "typed meanwhile");

		const err = await mirror.flush(adapter).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(VaultMirrorCaseCollisionError);
		expect((err as Error).message).toMatch(/already removed/);
		expect(await adapter.read(".git/HEAD")).toBe("old");
		expect(await adapter.read("Notes/typed.md")).toBe("typed meanwhile");
	});
});

describe("VaultMirror removed folders", () => {
	it("removes a folder git removed, so a file can take its name", async () => {
		const adapter = new MockAdapter();
		await adapter.mkdir(".git/refs/heads/topic");
		await adapter.write(".git/refs/heads/topic/one", "oid");
		const mirror = new VaultMirror();
		await mirror.hydrateAll(adapter);
		mirror.unlink(".git/refs/heads/topic/one");
		mirror.rmdir(".git/refs/heads/topic");
		mirror.writeFile(".git/refs/heads/topic", bytes("oid"));

		await mirror.flush(adapter);
		expect(adapter.folders.has(".git/refs/heads/topic")).toBe(false);
		expect(await adapter.read(".git/refs/heads/topic")).toBe("oid");
	});

	it("leaves a removed folder that gained a file since it was read", async () => {
		const adapter = new MockAdapter();
		await adapter.mkdir("old");
		await adapter.write("old/a.md", "alpha");
		const mirror = new VaultMirror();
		await mirror.hydrateAll(adapter);
		mirror.unlink("old/a.md");
		mirror.rmdir("old");
		await adapter.write("old/new.md", "typed meanwhile");

		await mirror.flush(adapter);
		expect(await adapter.read("old/new.md")).toBe("typed meanwhile");
		expect(adapter.files.has("old/a.md")).toBe(false);
	});

	it("does not touch the adapter for a folder created and removed between flushes", async () => {
		const adapter = new MockAdapter();
		const mirror = new VaultMirror();
		await mirror.hydrateAll(adapter);
		mirror.mkdir("tmp");
		mirror.rmdir("tmp");
		adapter.log = [];

		await mirror.flush(adapter);
		expect(adapter.log).toEqual([]);
	});

	it("keeps a folder that was removed and created again", async () => {
		const adapter = new MockAdapter();
		await adapter.mkdir("keep");
		const mirror = new VaultMirror();
		await mirror.hydrateAll(adapter);
		mirror.rmdir("keep");
		mirror.mkdir("keep");
		adapter.log = [];

		await mirror.flush(adapter);
		expect(adapter.folders.has("keep")).toBe(true);
		expect(adapter.log).toEqual([]);
	});

	it("fails when a deleted file is still there after removing it", async () => {
		const adapter = await seededAdapter();
		const mirror = new VaultMirror();
		await mirror.hydrateAll(adapter);
		mirror.unlink("a.md");
		adapter.remove = async () => {
			throw new Error("file is locked");
		};

		await expect(mirror.flush(adapter)).rejects.toThrow(/Couldn't remove "a.md" \(file is locked\)/);
	});

	it("tolerates a deleted file that is already gone", async () => {
		const adapter = await seededAdapter();
		const mirror = new VaultMirror();
		await mirror.hydrateAll(adapter);
		mirror.unlink("a.md");
		adapter.files.delete("a.md");

		await mirror.flush(adapter);
		expect(adapter.files.has("a.md")).toBe(false);
	});

	it("never removes a file the adapter never had", async () => {
		const adapter = new MockAdapter();
		await adapter.mkdir(".git");
		const mirror = new VaultMirror();
		await mirror.hydrateAll(adapter);
		mirror.writeFile(".git/config.lock", bytes("[core]"));
		mirror.rename(".git/config.lock", ".git/config");
		mirror.writeFile("scratch.tmp", bytes("x"));
		mirror.unlink("scratch.tmp");
		adapter.log = [];

		await mirror.flush(adapter);
		expect(adapter.log.filter(([op]) => op === "remove")).toEqual([]);
		expect(await adapter.read(".git/config")).toBe("[core]");
	});
});
