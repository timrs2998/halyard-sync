import type { AdapterStatLike } from "../../src/git/fs-adapter";
import { MockAdapter } from "./mock-adapter";

/**
 * A `MockAdapter` on a case-insensitive, case-preserving filesystem, like
 * Windows, macOS and iOS: each segment of a path resolves to the file or
 * folder already there under any capitalization, and a new name keeps the
 * capitalization it was created with.
 */
export class CaseInsensitiveAdapter extends MockAdapter {
	resolve(path: string): string {
		if (path === "/" || path === "") return path;
		let resolved = "";
		for (const segment of path.split("/")) {
			const candidate = resolved === "" ? segment : `${resolved}/${segment}`;
			resolved = this.existing(candidate) ?? candidate;
		}
		return resolved;
	}

	private existing(path: string): string | undefined {
		const folded = path.toLowerCase();
		for (const key of this.files.keys()) if (key.toLowerCase() === folded) return key;
		for (const key of this.folders) if (key.toLowerCase() === folded) return key;
		return undefined;
	}

	override async exists(path: string): Promise<boolean> {
		return super.exists(this.resolve(path));
	}
	override async stat(path: string): Promise<AdapterStatLike | null> {
		return super.stat(this.resolve(path));
	}
	override async readBinary(path: string): Promise<ArrayBuffer> {
		return super.readBinary(this.resolve(path));
	}
	override async read(path: string): Promise<string> {
		return super.read(this.resolve(path));
	}
	override async write(path: string, data: string): Promise<void> {
		return super.write(this.resolve(path), data);
	}
	override async writeBinary(path: string, data: ArrayBuffer): Promise<void> {
		return super.writeBinary(this.resolve(path), data);
	}
	override async mkdir(path: string): Promise<void> {
		return super.mkdir(this.resolve(path));
	}
	override async remove(path: string): Promise<void> {
		return super.remove(this.resolve(path));
	}
	override async rmdir(path: string, recursive: boolean): Promise<void> {
		return super.rmdir(this.resolve(path), recursive);
	}
	override async list(path: string): Promise<{ files: string[]; folders: string[] }> {
		return super.list(this.resolve(path));
	}
}
