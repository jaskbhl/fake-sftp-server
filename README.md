# @jaskbhl/fake-sftp-server

A real SFTP server with an in-memory file system, for testing Node.js code that talks SFTP.

- **Real protocol:** your code connects with its usual client (`ssh2-sftp-client`, `ssh2`, …) over a real socket. No mocks of the client library.
- **No Docker, no disk:** starts in milliseconds on a free port. Files live in memory.
- **Seed and inspect:** start with the files your code expects, then check what it uploaded, renamed or deleted.
- **Failure injection:** make a given operation fail with an SFTP error, or drop the connection mid-transfer.

```sh
npm install --save-dev @jaskbhl/fake-sftp-server
```

## Usage

```ts
import SftpClient from 'ssh2-sftp-client';
import { startFakeSftpServer, type FakeSftpServer } from '@jaskbhl/fake-sftp-server';

let server: FakeSftpServer;

beforeEach(async () => {
  server = await startFakeSftpServer({
    files: { '/in/invoices.csv': 'id,amount\n1,10\n' },
  });
});
afterEach(() => server.close());

it('imports invoices and archives the file', async () => {
  // Point your code at the fake server.
  await importInvoices(server.connectOptions); // { host, port, username, password }

  expect(server.exists('/in/invoices.csv')).toBe(false);
  expect(server.readText('/archive/invoices.csv')).toContain('1,10');
});

it('reports a permission error', async () => {
  server.injectFailure({ op: 'open', path: '/in/invoices.csv', status: 'PERMISSION_DENIED' });
  await expect(importInvoices(server.connectOptions)).rejects.toThrow();
});

it('survives a dropped connection', async () => {
  server.injectFailure({ op: 'read', action: 'disconnect' });
  // ...assert your retry logic
});
```

With `await using` (Node 20.4+ and TypeScript 5.2+), the server closes itself at the end of the block:

```ts
await using server = await startFakeSftpServer();
```

## API

### `startFakeSftpServer(options?)`

| Option | Default | |
| --- | --- | --- |
| `files` | `{}` | Files to start with: `{ path: string \| Uint8Array }`. Parent directories are created. |
| `users` | accept anyone | `{ username: password }`. When set, other credentials are rejected. |
| `port` | `0` | `0` picks a free port. |
| `host` | `'127.0.0.1'` | |
| `latencyMs` | `0` | Delay every reply, to simulate a slow server. |
| `hostKey` | generated | Host private key. By default an ed25519 key is generated once per process. |

Returns a `Promise<FakeSftpServer>`.

### `FakeSftpServer`

| Member | |
| --- | --- |
| `host`, `port` | Where the server listens. |
| `connectOptions` | `{ host, port, username, password }`, ready for your client's `connect()`. |
| `readFile(path)` / `readText(path, encoding?)` | File content, or `undefined` if there's no file. |
| `writeFile(path, content)` | Add or replace a file, even while clients are connected. |
| `mkdir(path)` | Create a directory and its parents. |
| `remove(path)` | Remove a file, or a directory and everything in it. |
| `exists(path)` / `isDirectory(path)` | |
| `listFiles(dir?)` | Every file path under `dir`, recursively, sorted. |
| `operations` | Every request received: `{ op, path, to?, username }`. |
| `injectFailure(rule)` | Make matching requests fail. Returns a function that removes the rule. |
| `clearFailures()` | Remove every failure rule. |
| `reset(files?)` | Replace all files, and clear `operations` and failure rules. |
| `disconnectAll()` | Drop every connected client. New connections are still accepted. |
| `close()` | Drop every client and stop listening. |

### Failure rules

```ts
server.injectFailure({
  op: 'open',              // an operation, a list of them, or '*'
  path: /\.csv$/,          // optional: exact path or RegExp
  action: 'error',         // 'error' (default) or 'disconnect'
  status: 'NO_SUCH_FILE',  // FAILURE (default) | NO_SUCH_FILE | PERMISSION_DENIED | OP_UNSUPPORTED
  message: 'disk full',    // optional error message
  times: 2,                // default 1; Infinity = every time
});
```

Operations: `open`, `read`, `write`, `close`, `stat`, `lstat`, `fstat`, `setstat`, `fsetstat`, `opendir`, `readdir`, `remove`, `rmdir`, `mkdir`, `rename`, `realpath`.

What each client call does on the wire: `get` is `open` then `read`. `put` is `open` then `write`. `list` is `opendir` then `readdir`. `exists` and `stat` are `stat`. `delete` is `remove`.

## Behavior

- Relative paths resolve against `/`, which is also the home and working directory.
- `rename` doesn't overwrite an existing destination, as in SFTP v3.
- Not supported: symlinks, SFTP extensions (such as `posix-rename@openssh.com`), public-key authentication, and the shell or exec channels.

## License

MIT
