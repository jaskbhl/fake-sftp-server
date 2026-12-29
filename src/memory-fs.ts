import { posix } from "node:path";

export type FileContent = string | Uint8Array;

/** Seed files: path → content. Parent directories are created automatically. */
export type FileTree = Record<string, FileContent>;

interface BaseEntry {
  /** Permission bits only (e.g. 0o644). The type bits are added when reporting attrs. */
  perm: number;
  /** Seconds since epoch. */
  mtime: number;
  atime: number;
}

export interface FileEntry extends BaseEntry {
  kind: "file";
  data: Buffer;
}

export interface DirEntry extends BaseEntry {
  kind: "dir";
}

export type Entry = FileEntry | DirEntry;

const S_IFREG = 0o100000;
const S_IFDIR = 0o040000;

const nowSeconds = () => Math.floor(Date.now() / 1000);

/** Absolute, normalized POSIX path. Relative paths resolve against `/`. */
export const normalizePath = (path: string): string => posix.resolve("/", path);

export class MemoryFs {
  private entries = new Map<string, Entry>();

  constructor(files: FileTree = {}) {
    this.reset(files);
  }

  reset(files: FileTree = {}): void {
    this.entries.clear();
    this.entries.set("/", newDir());
    for (const [path, content] of Object.entries(files))
      this.writeFile(path, content);
  }

  get(path: string): Entry | undefined {
    return this.entries.get(normalizePath(path));
  }

  /** Writes a file, creating parent directories. Overwrites an existing file. */
  writeFile(path: string, content: FileContent): void {
    const p = normalizePath(path);
    if (this.entries.get(p)?.kind === "dir")
      throw new Error(`${p} is a directory`);
    this.mkdirp(posix.dirname(p));
    const t = nowSeconds();
    this.entries.set(p, {
      kind: "file",
      data: toBuffer(content),
      perm: 0o644,
      mtime: t,
      atime: t,
    });
  }

  /** Creates a directory and its parents. No-op if it already exists. */
  mkdirp(path: string): void {
    const p = normalizePath(path);
    const existing = this.entries.get(p);
    if (existing?.kind === "dir") return;
    if (existing) throw new Error(`${p} exists and is not a directory`);
    this.mkdirp(posix.dirname(p));
    this.entries.set(p, newDir());
  }

  /** Puts an entry at `path` as is. The caller checks that the parent exists. */
  set(path: string, entry: Entry): void {
    this.entries.set(normalizePath(path), entry);
  }

  delete(path: string): boolean {
    const p = normalizePath(path);
    if (p === "/") return false;
    let deleted = false;
    for (const key of [...this.entries.keys()]) {
      if (key === p || key.startsWith(`${p}/`))
        deleted = this.entries.delete(key) || deleted;
    }
    return deleted;
  }

  /** Moves an entry and, for a directory, everything under it. */
  move(from: string, to: string): void {
    const src = normalizePath(from);
    const dst = normalizePath(to);
    for (const [key, entry] of [...this.entries]) {
      if (key === src || key.startsWith(`${src}/`)) {
        this.entries.delete(key);
        this.entries.set(dst + key.slice(src.length), entry);
      }
    }
  }

  /** Names of the direct children of a directory, sorted. */
  children(path: string): string[] {
    const dir = normalizePath(path);
    const prefix = dir === "/" ? "/" : `${dir}/`;
    const names: string[] = [];
    for (const key of this.entries.keys()) {
      if (
        key !== dir &&
        key.startsWith(prefix) &&
        !key.slice(prefix.length).includes("/")
      ) {
        names.push(key.slice(prefix.length));
      }
    }
    return names.sort();
  }

  /** Every file path under `path`, recursively, sorted. */
  listFiles(path = "/"): string[] {
    const dir = normalizePath(path);
    const prefix = dir === "/" ? "/" : `${dir}/`;
    return [...this.entries]
      .filter(([key, e]) => e.kind === "file" && key.startsWith(prefix))
      .map(([key]) => key)
      .sort();
  }
}

export function attrsOf(entry: Entry) {
  return {
    mode: (entry.kind === "dir" ? S_IFDIR : S_IFREG) | entry.perm,
    uid: 0,
    gid: 0,
    size: entry.kind === "file" ? entry.data.length : 4096,
    atime: entry.atime,
    mtime: entry.mtime,
  };
}

const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

/** An `ls -l` style line. Some clients (ssh2-sftp-client's list()) parse the type and rights from it. */
export function longnameOf(name: string, entry: Entry): string {
  const bits = "rwxrwxrwx"
    .split("")
    .map((c, i) => (entry.perm & (1 << (8 - i)) ? c : "-"))
    .join("");
  const d = new Date(entry.mtime * 1000);
  const time = `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
  const date = `${MONTHS[d.getUTCMonth()]} ${String(d.getUTCDate()).padStart(2, " ")} ${time}`;
  const size = attrsOf(entry).size;
  return `${entry.kind === "dir" ? "d" : "-"}${bits}    1 user     user     ${String(size).padStart(8)} ${date} ${name}`;
}

export function newDir(): DirEntry {
  const t = nowSeconds();
  return { kind: "dir", perm: 0o755, mtime: t, atime: t };
}

export function newFile(): FileEntry {
  const t = nowSeconds();
  return {
    kind: "file",
    data: Buffer.alloc(0),
    perm: 0o644,
    mtime: t,
    atime: t,
  };
}

export function toBuffer(content: FileContent): Buffer {
  return typeof content === "string"
    ? Buffer.from(content)
    : Buffer.from(content);
}

export function touch(entry: Entry): void {
  entry.mtime = nowSeconds();
}
