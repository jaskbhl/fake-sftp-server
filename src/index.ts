import { posix } from "node:path";
import { timingSafeEqual } from "node:crypto";
import type { AddressInfo } from "node:net";
import ssh2 from "ssh2";
import type { Connection, SFTPWrapper } from "ssh2";
import {
  MemoryFs,
  attrsOf,
  longnameOf,
  newDir,
  newFile,
  normalizePath,
  toBuffer,
  touch,
  type FileContent,
  type FileTree,
} from "./memory-fs.js";

export type { FileContent, FileTree } from "./memory-fs.js";

const { Server, utils } = ssh2;
const { OPEN_MODE, STATUS_CODE } = utils.sftp;

/** SFTP operations, named after the client calls that trigger them. */
export type SftpOperation =
  | "open"
  | "read"
  | "write"
  | "close"
  | "stat"
  | "lstat"
  | "fstat"
  | "setstat"
  | "fsetstat"
  | "opendir"
  | "readdir"
  | "remove"
  | "rmdir"
  | "mkdir"
  | "rename"
  | "realpath";

export type FailureStatus =
  "FAILURE" | "NO_SUCH_FILE" | "PERMISSION_DENIED" | "OP_UNSUPPORTED";

export interface FailureRule {
  /** Which operation(s) to fail. `'*'` matches all of them. */
  op: SftpOperation | SftpOperation[] | "*";
  /** Only fail when the path matches (exact string after normalization, or a RegExp). */
  path?: string | RegExp;
  /**
   * `'error'` (default): reply with an SFTP error status.
   * `'disconnect'`: drop the client's connection, as a flaky network would.
   */
  action?: "error" | "disconnect";
  /** SFTP status to reply with when `action` is `'error'`. Default `'FAILURE'`. */
  status?: FailureStatus;
  /** Error message sent to the client. */
  message?: string;
  /** How many matching requests to fail. Default 1. Use `Infinity` to fail every time. */
  times?: number;
}

export interface RecordedOperation {
  op: SftpOperation;
  path: string;
  /** Destination path, for `rename`. */
  to?: string;
  username: string;
}

export interface FakeSftpServerOptions {
  /** Files to start with: path → content. Parent directories are created. */
  files?: FileTree;
  /**
   * Allowed username → password pairs. When omitted, any username and password
   * (or no password) is accepted.
   */
  users?: Record<string, string>;
  /** Port to listen on. Default 0: a free port picked by the OS. */
  port?: number;
  /** Default `127.0.0.1`. */
  host?: string;
  /** Delay every SFTP reply by this many milliseconds, to simulate a slow server. */
  latencyMs?: number;
  /** Host private key (PEM or OpenSSH). Default: an ed25519 key generated once per process. */
  hostKey?: string | Buffer;
}

export interface ConnectOptions {
  host: string;
  port: number;
  username: string;
  password: string;
}

export interface FakeSftpServer {
  readonly host: string;
  readonly port: number;
  /** Ready to pass to `ssh2-sftp-client`'s `connect()` or `ssh2`'s `Client#connect()`. */
  readonly connectOptions: ConnectOptions;
  /** Every request the server received, in order. */
  readonly operations: readonly RecordedOperation[];

  /** File content, or `undefined` if there is no file at `path`. */
  readFile(path: string): Buffer | undefined;
  /** File content as text, or `undefined` if there is no file at `path`. */
  readText(path: string, encoding?: BufferEncoding): string | undefined;
  /** Writes a file, creating parent directories. */
  writeFile(path: string, content: FileContent): void;
  /** Creates a directory and its parents. */
  mkdir(path: string): void;
  /** Removes a file, or a directory with everything in it. Returns whether anything was removed. */
  remove(path: string): boolean;
  exists(path: string): boolean;
  isDirectory(path: string): boolean;
  /** Every file path under `dir` (default `/`), recursively, sorted. */
  listFiles(dir?: string): string[];
  /** Replaces the whole file system with `files`, and clears operations and failure rules. */
  reset(files?: FileTree): void;

  /** Makes matching requests fail. Returns a function that removes the rule. */
  injectFailure(rule: FailureRule): () => void;
  clearFailures(): void;
  /** Drops every open client connection. The server keeps accepting new ones. */
  disconnectAll(): void;
  /** Drops every connection and stops listening. */
  close(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
}

interface FileHandle {
  kind: "file";
  path: string;
  read: boolean;
  write: boolean;
  append: boolean;
}

interface DirHandle {
  kind: "dir";
  path: string;
  listed: boolean;
}

interface ActiveRule extends FailureRule {
  remaining: number;
}

let defaultHostKey: string | undefined;

function getDefaultHostKey(): string {
  defaultHostKey ??= utils.generateKeyPairSync("ed25519").private;
  return defaultHostKey;
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Starts an SFTP server backed by an in-memory file system. */
export async function startFakeSftpServer(
  options: FakeSftpServerOptions = {},
): Promise<FakeSftpServer> {
  const fs = new MemoryFs(options.files);
  const operations: RecordedOperation[] = [];
  let rules: ActiveRule[] = [];
  const clients = new Set<Connection>();
  const latency = options.latencyMs ?? 0;

  const takeFailure = (
    op: SftpOperation,
    path: string,
  ): ActiveRule | undefined => {
    const rule = rules.find(
      (r) =>
        r.remaining > 0 &&
        (r.op === "*" ||
          r.op === op ||
          (Array.isArray(r.op) && r.op.includes(op))) &&
        (r.path === undefined ||
          (typeof r.path === "string"
            ? normalizePath(r.path) === path
            : r.path.test(path))),
    );
    if (rule) rule.remaining--;
    return rule;
  };

  const server = new Server(
    { hostKeys: [options.hostKey ?? getDefaultHostKey()] },
    (client) => {
      clients.add(client);
      client.on("close", () => clients.delete(client));
      // A client that vanishes mid-request shouldn't crash the test process.
      client.on("error", () => {});

      let username = "";
      client.on("authentication", (ctx) => {
        username = ctx.username;
        if (!options.users) return ctx.accept();
        const expected = options.users[ctx.username];
        if (
          ctx.method === "password" &&
          expected !== undefined &&
          safeEqual(ctx.password, expected)
        ) {
          return ctx.accept();
        }
        ctx.reject(["password"]);
      });

      client.on("ready", () => {
        client.on("session", (acceptSession) => {
          const session = acceptSession();
          session.on("sftp", (acceptSftp) => {
            serveSftp(acceptSftp(), client, () => username);
          });
        });
      });
    },
  );

  function serveSftp(
    sftp: SFTPWrapper,
    client: Connection,
    user: () => string,
  ): void {
    const handles = new Map<number, FileHandle | DirHandle>();
    let nextHandle = 0;

    const newHandle = (h: FileHandle | DirHandle): Buffer => {
      const id = nextHandle++;
      handles.set(id, h);
      const buf = Buffer.alloc(4);
      buf.writeUInt32BE(id, 0);
      return buf;
    };
    const handleOf = (buf: Buffer) =>
      buf.length === 4 ? handles.get(buf.readUInt32BE(0)) : undefined;

    /**
     * Wraps every request: records it, applies failure rules and latency,
     * and turns unexpected exceptions into a FAILURE status.
     */
    const run = (
      op: SftpOperation,
      reqid: number,
      path: string,
      handler: () => void,
      to?: string,
    ): void => {
      operations.push({
        op,
        path,
        ...(to === undefined ? {} : { to }),
        username: user(),
      });
      const go = () => {
        const rule = takeFailure(op, path);
        if (rule?.action === "disconnect") {
          client.end();
          return;
        }
        if (rule) {
          sftp.status(
            reqid,
            STATUS_CODE[rule.status ?? "FAILURE"],
            rule.message ?? `Injected failure: ${op} ${path}`,
          );
          return;
        }
        try {
          handler();
        } catch (err) {
          sftp.status(
            reqid,
            STATUS_CODE.FAILURE,
            err instanceof Error ? err.message : String(err),
          );
        }
      };
      if (latency > 0) setTimeout(go, latency);
      else go();
    };

    const noSuchFile = (reqid: number, path: string) =>
      sftp.status(reqid, STATUS_CODE.NO_SUCH_FILE, `No such file: ${path}`);
    const failure = (reqid: number, message: string) =>
      sftp.status(reqid, STATUS_CODE.FAILURE, message);
    const ok = (reqid: number) => sftp.status(reqid, STATUS_CODE.OK);
    const badHandle = (reqid: number) => failure(reqid, "Invalid handle");

    const applyAttrs = (
      path: string,
      attrs: { mode?: number; mtime?: number; atime?: number },
    ) => {
      const entry = fs.get(path);
      if (!entry) return false;
      if (typeof attrs.mode === "number") entry.perm = attrs.mode & 0o7777;
      if (typeof attrs.mtime === "number") entry.mtime = attrs.mtime;
      if (typeof attrs.atime === "number") entry.atime = attrs.atime;
      return true;
    };

    sftp.on("OPEN", (reqid, filename, flags) => {
      const path = normalizePath(filename);
      run("open", reqid, path, () => {
        let entry = fs.get(path);
        if (entry?.kind === "dir")
          return failure(reqid, `Is a directory: ${path}`);
        if (entry && flags & OPEN_MODE.CREAT && flags & OPEN_MODE.EXCL) {
          return failure(reqid, `File exists: ${path}`);
        }
        if (!entry) {
          if (!(flags & OPEN_MODE.CREAT)) return noSuchFile(reqid, path);
          if (fs.get(posix.dirname(path))?.kind !== "dir")
            return noSuchFile(reqid, posix.dirname(path));
          entry = newFile();
          fs.set(path, entry);
        } else if (flags & OPEN_MODE.TRUNC) {
          entry.data = Buffer.alloc(0);
          touch(entry);
        }
        sftp.handle(
          reqid,
          newHandle({
            kind: "file",
            path,
            read: Boolean(flags & OPEN_MODE.READ),
            write: Boolean(flags & (OPEN_MODE.WRITE | OPEN_MODE.APPEND)),
            append: Boolean(flags & OPEN_MODE.APPEND),
          }),
        );
      });
    });

    sftp.on("READ", (reqid, handle, offset, length) => {
      const h = handleOf(handle);
      run("read", reqid, h?.path ?? "", () => {
        if (h?.kind !== "file") return badHandle(reqid);
        if (!h.read)
          return sftp.status(
            reqid,
            STATUS_CODE.PERMISSION_DENIED,
            "File not opened for reading",
          );
        const entry = fs.get(h.path);
        if (entry?.kind !== "file") return noSuchFile(reqid, h.path);
        if (offset >= entry.data.length)
          return sftp.status(reqid, STATUS_CODE.EOF);
        sftp.data(reqid, entry.data.subarray(offset, offset + length));
      });
    });

    sftp.on("WRITE", (reqid, handle, offset, data) => {
      const h = handleOf(handle);
      run("write", reqid, h?.path ?? "", () => {
        if (h?.kind !== "file") return badHandle(reqid);
        if (!h.write)
          return sftp.status(
            reqid,
            STATUS_CODE.PERMISSION_DENIED,
            "File not opened for writing",
          );
        const entry = fs.get(h.path);
        if (entry?.kind !== "file") return noSuchFile(reqid, h.path);
        const at = h.append ? entry.data.length : offset;
        const end = at + data.length;
        if (end > entry.data.length) {
          const grown = Buffer.alloc(end);
          entry.data.copy(grown);
          entry.data = grown;
        }
        data.copy(entry.data, at);
        touch(entry);
        ok(reqid);
      });
    });

    sftp.on("CLOSE", (reqid, handle) => {
      const h = handleOf(handle);
      run("close", reqid, h?.path ?? "", () => {
        if (!h) return badHandle(reqid);
        handles.delete(handle.readUInt32BE(0));
        ok(reqid);
      });
    });

    const statHandler =
      (op: "stat" | "lstat") => (reqid: number, rawPath: string) => {
        const path = normalizePath(rawPath);
        run(op, reqid, path, () => {
          const entry = fs.get(path);
          if (!entry) return noSuchFile(reqid, path);
          sftp.attrs(reqid, attrsOf(entry));
        });
      };
    sftp.on("STAT", statHandler("stat"));
    sftp.on("LSTAT", statHandler("lstat"));

    sftp.on("FSTAT", (reqid, handle) => {
      const h = handleOf(handle);
      run("fstat", reqid, h?.path ?? "", () => {
        if (!h) return badHandle(reqid);
        const entry = fs.get(h.path);
        if (!entry) return noSuchFile(reqid, h.path);
        sftp.attrs(reqid, attrsOf(entry));
      });
    });

    sftp.on("SETSTAT", (reqid, rawPath, attrs) => {
      const path = normalizePath(rawPath);
      run("setstat", reqid, path, () =>
        applyAttrs(path, attrs) ? ok(reqid) : noSuchFile(reqid, path),
      );
    });

    sftp.on("FSETSTAT", (reqid, handle, attrs) => {
      const h = handleOf(handle);
      run("fsetstat", reqid, h?.path ?? "", () => {
        if (!h) return badHandle(reqid);
        return applyAttrs(h.path, attrs)
          ? ok(reqid)
          : noSuchFile(reqid, h.path);
      });
    });

    sftp.on("OPENDIR", (reqid, rawPath) => {
      const path = normalizePath(rawPath);
      run("opendir", reqid, path, () => {
        const entry = fs.get(path);
        if (!entry) return noSuchFile(reqid, path);
        if (entry.kind !== "dir")
          return failure(reqid, `Not a directory: ${path}`);
        sftp.handle(reqid, newHandle({ kind: "dir", path, listed: false }));
      });
    });

    sftp.on("READDIR", (reqid, handle) => {
      const h = handleOf(handle);
      run("readdir", reqid, h?.path ?? "", () => {
        if (h?.kind !== "dir") return badHandle(reqid);
        const names = h.listed ? [] : fs.children(h.path);
        h.listed = true;
        if (names.length === 0) return sftp.status(reqid, STATUS_CODE.EOF);
        sftp.name(
          reqid,
          names.map((name) => {
            const entry = fs.get(posix.join(h.path, name))!;
            return {
              filename: name,
              longname: longnameOf(name, entry),
              attrs: attrsOf(entry),
            };
          }),
        );
      });
    });

    sftp.on("REMOVE", (reqid, rawPath) => {
      const path = normalizePath(rawPath);
      run("remove", reqid, path, () => {
        const entry = fs.get(path);
        if (!entry) return noSuchFile(reqid, path);
        if (entry.kind === "dir")
          return failure(reqid, `Is a directory: ${path}`);
        fs.delete(path);
        ok(reqid);
      });
    });

    sftp.on("RMDIR", (reqid, rawPath) => {
      const path = normalizePath(rawPath);
      run("rmdir", reqid, path, () => {
        const entry = fs.get(path);
        if (!entry) return noSuchFile(reqid, path);
        if (entry.kind !== "dir")
          return failure(reqid, `Not a directory: ${path}`);
        if (path === "/")
          return sftp.status(
            reqid,
            STATUS_CODE.PERMISSION_DENIED,
            "Cannot remove /",
          );
        if (fs.children(path).length > 0)
          return failure(reqid, `Directory not empty: ${path}`);
        fs.delete(path);
        ok(reqid);
      });
    });

    sftp.on("MKDIR", (reqid, rawPath, attrs) => {
      const path = normalizePath(rawPath);
      run("mkdir", reqid, path, () => {
        if (fs.get(path)) return failure(reqid, `File exists: ${path}`);
        if (fs.get(posix.dirname(path))?.kind !== "dir")
          return noSuchFile(reqid, posix.dirname(path));
        const dir = newDir();
        if (typeof attrs.mode === "number") dir.perm = attrs.mode & 0o7777;
        fs.set(path, dir);
        ok(reqid);
      });
    });

    sftp.on("RENAME", (reqid, rawFrom, rawTo) => {
      const from = normalizePath(rawFrom);
      const to = normalizePath(rawTo);
      run(
        "rename",
        reqid,
        from,
        () => {
          if (!fs.get(from)) return noSuchFile(reqid, from);
          // SFTP v3 rename does not overwrite (posix-rename is the extension that does).
          if (fs.get(to)) return failure(reqid, `File exists: ${to}`);
          if (fs.get(posix.dirname(to))?.kind !== "dir")
            return noSuchFile(reqid, posix.dirname(to));
          if (to.startsWith(`${from}/`))
            return failure(reqid, "Cannot move a directory into itself");
          fs.move(from, to);
          ok(reqid);
        },
        to,
      );
    });

    sftp.on("REALPATH", (reqid, rawPath) => {
      const path = normalizePath(rawPath);
      run("realpath", reqid, path, () => {
        sftp.name(reqid, [
          { filename: path, longname: path, attrs: {} as never },
        ]);
      });
    });
  }

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, options.host ?? "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const address = server.address() as AddressInfo;
  const [firstUser, firstPassword] = Object.entries(
    options.users ?? { test: "test" },
  )[0] ?? ["test", "test"];

  const disconnectAll = () => {
    for (const client of clients) client.end();
  };

  const close = async () => {
    disconnectAll();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };

  return {
    host: address.address,
    port: address.port,
    connectOptions: {
      host: address.address,
      port: address.port,
      username: firstUser,
      password: firstPassword,
    },
    operations,
    readFile: (path) => {
      const entry = fs.get(path);
      return entry?.kind === "file" ? Buffer.from(entry.data) : undefined;
    },
    readText: (path, encoding = "utf8") => {
      const entry = fs.get(path);
      return entry?.kind === "file" ? entry.data.toString(encoding) : undefined;
    },
    writeFile: (path, content) => fs.writeFile(path, toBuffer(content)),
    mkdir: (path) => fs.mkdirp(path),
    remove: (path) => fs.delete(path),
    exists: (path) => fs.get(path) !== undefined,
    isDirectory: (path) => fs.get(path)?.kind === "dir",
    listFiles: (dir) => fs.listFiles(dir),
    reset: (files) => {
      fs.reset(files);
      operations.length = 0;
      rules = [];
    },
    injectFailure: (rule) => {
      const active: ActiveRule = { ...rule, remaining: rule.times ?? 1 };
      rules.push(active);
      return () => {
        rules = rules.filter((r) => r !== active);
      };
    },
    clearFailures: () => {
      rules = [];
    },
    disconnectAll,
    close,
    [Symbol.asyncDispose]: close,
  };
}
