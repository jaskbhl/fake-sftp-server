import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import SftpClient from "ssh2-sftp-client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startFakeSftpServer, type FakeSftpServer } from "../src/index.js";

type ConnectConfig = Parameters<SftpClient['connect']>[0];

let server: FakeSftpServer;
let client: SftpClient;

async function connect(
  s = server,
  overrides: Partial<ConnectConfig> = {},
) {
  const c = new SftpClient();
  await c.connect({
    ...s.connectOptions,
    readyTimeout: 2000,
    ...overrides,
  });
  return c;
}

beforeEach(async () => {
  server = await startFakeSftpServer({
    files: { "/in/invoices.csv": "id,amount\n1,10\n", "/in/old/2025.csv": "x" },
  });
  client = await connect();
});

afterEach(async () => {
  await client.end().catch(() => {});
  await server.close();
});

describe("files", () => {
  it("serves seeded files", async () => {
    const data = await client.get("/in/invoices.csv");
    expect(data.toString()).toBe("id,amount\n1,10\n");
  });

  it("exposes uploads to the test", async () => {
    await client.put(Buffer.from("hello"), "/in/new.txt");
    expect(server.readText("/in/new.txt")).toBe("hello");
  });

  it("round-trips a large binary file with fastPut / fastGet", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fake-sftp-"));
    const big = Buffer.alloc(3 * 1024 * 1024);
    for (let i = 0; i < big.length; i++) big[i] = (i * 31) % 251;
    writeFileSync(join(dir, "up.bin"), big);

    await client.fastPut(join(dir, "up.bin"), "/big.bin");
    expect(server.readFile("/big.bin")?.equals(big)).toBe(true);

    await client.fastGet("/big.bin", join(dir, "down.bin"));
    expect(readFileSync(join(dir, "down.bin")).equals(big)).toBe(true);
  });

  it("appends", async () => {
    await client.append(Buffer.from("2,20\n"), "/in/invoices.csv");
    expect(server.readText("/in/invoices.csv")).toBe("id,amount\n1,10\n2,20\n");
  });

  it("reports a missing file as an error", async () => {
    await expect(client.get("/nope.csv")).rejects.toThrow(/No such file/);
  });

  it("lets the test write files while a client is connected", async () => {
    server.writeFile("/in/late.csv", "late");
    expect((await client.get("/in/late.csv")).toString()).toBe("late");
  });
});

describe("directories", () => {
  it("lists a directory with types and sizes", async () => {
    const list = await client.list("/in");
    expect(list.map(({ type, name, size }) => ({ type, name, size }))).toEqual([
      { type: "-", name: "invoices.csv", size: 15 },
      { type: "d", name: "old", size: 4096 },
    ]);
  });

  it("answers exists() like a real server", async () => {
    expect(await client.exists("/in/invoices.csv")).toBe("-");
    expect(await client.exists("/in/old")).toBe("d");
    expect(await client.exists("/missing")).toBe(false);
  });

  it("creates directories recursively and removes them", async () => {
    await client.mkdir("/a/b/c", true);
    expect(server.isDirectory("/a/b/c")).toBe(true);
    await client.rmdir("/a", true);
    expect(server.exists("/a")).toBe(false);
  });

  it("refuses to remove a non-empty directory without recursive", async () => {
    await expect(client.rmdir("/in/old")).rejects.toThrow();
    expect(server.exists("/in/old/2025.csv")).toBe(true);
  });

  it("renames files and directories", async () => {
    server.mkdir("/archive");
    await client.rename("/in/invoices.csv", "/archive/invoices.csv");
    await client.rename("/in/old", "/archive/old");
    expect(server.listFiles()).toEqual([
      "/archive/invoices.csv",
      "/archive/old/2025.csv",
    ]);
  });

  it("deletes files", async () => {
    await client.delete("/in/invoices.csv");
    expect(server.listFiles("/in")).toEqual(["/in/old/2025.csv"]);
  });

  it("resolves relative paths against /", async () => {
    expect(await client.cwd()).toBe("/");
    expect((await client.get("in/invoices.csv")).toString()).toContain(
      "id,amount",
    );
  });
});

describe("failures", () => {
  it("fails the next matching request, once", async () => {
    server.injectFailure({
      op: "open",
      path: "/in/invoices.csv",
      status: "PERMISSION_DENIED",
    });
    await expect(client.get("/in/invoices.csv")).rejects.toThrow(
      /Injected failure/,
    );
    await expect(client.get("/in/invoices.csv")).resolves.toBeInstanceOf(
      Buffer,
    );
  });

  it("matches paths with a RegExp and a custom message", async () => {
    server.injectFailure({
      op: ["open"],
      path: /\.csv$/,
      message: "disk full",
      times: Infinity,
    });
    await expect(client.put(Buffer.from("x"), "/a.csv")).rejects.toThrow(
      /disk full/,
    );
    await expect(client.put(Buffer.from("x"), "/b.csv")).rejects.toThrow(
      /disk full/,
    );
    await client.put(Buffer.from("x"), "/c.txt");
    expect(server.listFiles("/")).toContain("/c.txt");
  });

  it("can be removed", async () => {
    const remove = server.injectFailure({ op: "*", times: Infinity });
    remove();
    await expect(client.list("/")).resolves.toHaveLength(1);
  });

  it("drops the connection mid-transfer", async () => {
    server.injectFailure({ op: "read", action: "disconnect" });
    await expect(client.get("/in/invoices.csv")).rejects.toThrow();
    // The server still accepts new connections.
    const fresh = await connect();
    expect((await fresh.get("/in/invoices.csv")).toString()).toContain("id");
    await fresh.end();
  });

  it("disconnectAll() drops every client", async () => {
    const closed = new Promise<void>((resolve) =>
      client.on("close", () => resolve()),
    );
    server.disconnectAll();
    await closed;
  });
});

describe("server", () => {
  it("records operations", async () => {
    await client.get("/in/invoices.csv");
    const ops = server.operations
      .filter((o) => o.op !== "realpath")
      .map((o) => `${o.op} ${o.path}`);
    expect(ops).toContain("open /in/invoices.csv");
    expect(ops).toContain("read /in/invoices.csv");
    expect(server.operations.every((o) => o.username === "test")).toBe(true);
  });

  it("reset() restores a clean state", async () => {
    await client.put(Buffer.from("x"), "/x");
    server.injectFailure({ op: "*", times: Infinity });
    server.reset({ "/fresh.txt": "new" });
    expect(server.listFiles()).toEqual(["/fresh.txt"]);
    expect(server.operations).toHaveLength(0);
    expect((await client.get("/fresh.txt")).toString()).toBe("new");
  });

  it("checks credentials when users are given", async () => {
    const strict = await startFakeSftpServer({ users: { alice: "s3cret" } });
    try {
      await expect(connect(strict, { password: "wrong" })).rejects.toThrow(
        /authentication/i,
      );
      const ok = await connect(strict);
      expect(strict.connectOptions.username).toBe("alice");
      await ok.end();
    } finally {
      await strict.close();
    }
  });

  it("adds latency", async () => {
    const slow = await startFakeSftpServer({
      files: { "/a": "a" },
      latencyMs: 50,
    });
    try {
      const c = await connect(slow);
      const start = Date.now();
      await c.stat("/a");
      expect(Date.now() - start).toBeGreaterThanOrEqual(45);
      await c.end();
    } finally {
      await slow.close();
    }
  });

  it("works with `await using`", async () => {
    let port: number;
    {
      await using s = await startFakeSftpServer();
      port = s.port;
    }
    const c = new SftpClient();
    await expect(
      c.connect({
        host: "127.0.0.1",
        port,
        username: "x",
        password: "x",
      }),
    ).rejects.toThrow();
  });
});
