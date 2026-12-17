# Database viewer — Plan 5: SSH tunnel through a bastion

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Behind `betaDatabase`, a data source can reach its database through an SSH bastion, authenticated by a private key file or by a dedicated ed25519 key pair that Argus generates and keeps in the Keychain. The bastion's host key is trusted on first use after the user confirms its fingerprint, then must match exactly. Test connection reports each hop. The metadata pool, every console session, the side `KILL QUERY` connection, whole-result exports (3b), grid Submit sessions (Plan 4) and agent sessions (Plan 6) all go through the tunnel.

**Architecture:** `server/src/services/db/ssh/` holds an `SshTunnel` (one `ssh2` client: host-key check, keepalive, one automatic reconnect, `forwardOut` channels) and a `TunnelManager` that shares one tunnel per data source among pools and sessions by reference count and closes it when the last one closes. A `withTunnel(driver, tunnels)` wrapper hands mysql2 a `stream` factory (one `forwardOut` channel per MySQL connection) and leaves `host` as the real DB host, so TLS `verifyIdentity`, `servername` and the RDS CA choice are unchanged. `createDbWiring` wraps its single driver once (`const driver = withTunnel(deps.driver, tunnels)`) and hands that one object to every DB-opening service: `ConnectionManager`, `ConsoleService`, `ExportService` (3b), `ChangesetService` (Plan 4) and, in Plan 6, `AgentDbService`. None of them changes (ruling G1). There is no local listening port: each MySQL connection is an in-process SSH channel.

**Tech Stack:** `ssh2` ^1.17 (client, server mode in tests, `utils.generateKeyPairSync`, `utils.parseKey`), mysql2 `stream` option, node:test (+tsx), React + Vitest, Electron `dialog.showOpenDialog`, Docker (opt-in integration test).

**Spec:** `docs/superpowers/specs/2026-12-14-database-viewer-design.md`: "SSH tunnel", "Data sources (global)" (`ssh?` fields, Keychain accounts), the New data source dialog's *SSH* section and per-hop Test connection, "TLS" (the tunnel paragraph), "Constraints from the codebase" (Packaging, Keychain), "Testing" (the `ssh2` server-mode test server). Plans 1, 2, 3a, 3b and 4 are done. **The code on `feat/database-viewer-3` outranks every plan** for existing names. Cross-plan rulings G1–G18 (`.superpowers/sdd/xplan/preflight-3b-4-5-6.md`) are binding; this plan carries G1 (it owns the wrapping and the `each service is tunneled` test), G3, G5, G9, G10, G11, G12, G13 and G18.

## Global Constraints

- Everything in the Global Constraints of Plans 1–3 still holds: server runtime deps go in the **root** `package.json`; server and electron code only `import type` from `@argus/shared`; no secret goes into any response, socket payload, log, `server/data/*.json` or error message; on every `/api/databases/*` route the exposure check (403) runs before the beta check (404); `npm run verify` is green before every code commit.
- Secrets live in the Keychain under service `Argus Database`, accounts `<id>:password`, `<id>:ssh-passphrase` and (new) `<id>:ssh-key` for the Argus-generated private key. The private key is never written to disk, never sent to the renderer, and never logged. The **public** key and the host-key fingerprint are not secret and are stored on the data source.
- `DbConnectOptions.host` stays the real DB host on every path. The tunnel only supplies mysql2's `stream`. Never rewrite `host` to `127.0.0.1`.
- **Saved secrets in `POST /test` pair on the target they could leak to (ruling G3):**
  - The SSH key (file passphrase or Argus key) goes to a test only when the SSH key target is unchanged: `ssh.host`, `ssh.port`, `ssh.user`, `ssh.keySource`, `ssh.keyPath` (`sameSshKeyTarget`). The host-key fingerprint is **not** part of it: public-key auth signs the session id, so a bastion with a new host key can't relay or steal the key. This is what lets Trust host key → rerun work for a saved Argus-key source.
  - The DB password goes to a test only when the DB target, the TLS mode and the SSH key target are unchanged **and** either the fingerprint is unchanged or the effective TLS mode is `verify` (`sameTarget`). With TLS `encrypt` / `off` after Trust new key, the password could cross a MITM bastion, so the user types it again.
  - Tunnel sharing (`shareKey`) keeps the fingerprint.
- **One driver, every service tunneled (ruling G1):** every DB-opening service gets its driver from `createDbWiring`'s single tunnel-wrapped driver; `buildMysqlConfig` throws when `opts.ssh` is set without `opts.stream` (fail closed: an SSH source never connects direct). Task 6's `each service is tunneled` test proves it per service.
- The data source dialog and `POST /test` sit behind 3b Task 0's renderer-only gate; this plan adds no route and no gate.
- **Close order (ruling G5):** beta off and shutdown close consoles, connections, `exports.closeAll()`, `changes.closeAll()`, (Plan 6: `agent.closeAll()`), then **last** `tunnels.closeAll()`.
- Every code task runs `npm run verify`, then the implementer commits (ruling G9, the 3a practice).
- Bastion authentication is by key only (spec: "authenticated by a private key file"). No password auth, no ssh-agent, no multi-hop (spec non-goals).
- Every network step has a deadline: SSH ready = the data source's `connectTimeoutMs` (default 10000), each `forwardOut` = `connectTimeoutMs`, tunnel close = 1000 ms then `destroy`. Keepalive: `keepaliveInterval: 15000`, `keepaliveCountMax: 3`.
- Fingerprint format: OpenSSH's `SHA256:` + unpadded base64 of the SHA-256 of the host key blob, matching `/^SHA256:[A-Za-z0-9+/]{43}$/`.
- The packaged app must not load or build a native module for `ssh2`. `cpu-features` is replaced by a stub, and `ssh2`'s optional crypto binding is excluded from the bundle, so ssh2 uses its pure-JS and `node:crypto` paths. Packaging needs no compiler.
- Copy follows `docs/design/writing-guide.md`: sentence case, nouns "data source", "bastion", "host key", "public key".

## Decisions this plan makes (spec left them open or the brief asked)

- **No local listening port.** Each MySQL connection gets its own `forwardOut` channel, handed to mysql2 through its `stream` factory. The spec's "local forward on 127.0.0.1:<ephemeral>" is replaced, for two reasons. A loopback listener lets any local process reach the database through the bastion without the key. And a channel error ("bastion couldn't reach the database") then reaches mysql2 as itself, not as a generic "connection lost". The status bar shows the hop as `SSH user@bastion:22 → user@db-host:3306`.
- **Two key sources.** `keySource: 'file'` (the spec's key file at `keyPath`; ed25519/RSA/ECDSA; passphrase in the Keychain) or `'argus'` (the "dedicated key pair": Argus generates ed25519 with `ssh2.utils.generateKeyPairSync` on save, stores the OpenSSH private key in the Keychain as `<id>:ssh-key` with no passphrase, and stores the `ssh-ed25519 … argus-<name>` public key on the data source). A missing `keySource` means `'file'`, so existing entries keep working. The dialog shows the public key with **Copy** once the data source is saved. The key is generated only on save, because the Keychain account needs the data source id.
- **Host key: trust on first use, then exact match.** With no stored fingerprint, Test connection stops at the `ssh` step and returns `hostKey: { status: 'unknown', fingerprint }`. The user confirms with **Trust host key**: the form stores the fingerprint and runs the test again, and Save persists it. A pool or console connect with no stored fingerprint never opens a socket and fails with "Confirm the bastion's host key first…". A mismatch is a hard error everywhere. Only the dialog's explicit **Trust new key** (danger button) replaces it.
- **Reconnect.** When the SSH connection drops while in use, the tunnel tries one automatic reconnect. If that works, the next drop gets its own retry. If it fails, every pending and new channel fails with "Lost the SSH connection to the bastion…", the tunnel is dropped, and the data source's pools, console sessions and running exports are closed (`exports.closeForDataSource`, ruling G5; `db:changed`), so the next use starts from scratch and shows the bastion error. A Submit or agent session in flight fails on its own channel error.
- **A released tunnel stays open 30 s** (`TUNNEL_IDLE_MS = 30000`, ruling G18), so per-call agent sessions (Plan 6) and a quick reconnect reuse it instead of a new SSH handshake each time. `closeFor` and `closeAll` stay immediate.
- **Test connection steps:** `ssh` (bastion reached and host key OK), `sshAuth` (key accepted), `connect` (DB reached through the bastion), `login`, `query`. A bastion that can't reach the DB fails `connect` with the forward error.
- **The test route uses its own short-lived tunnel**, never the shared one, so that it can time each hop and test unsaved settings.

## Review Focus

1. **A changed SSH field paired with saved secrets.** A test body that changes `ssh.host`, `ssh.port`, `ssh.user`, `ssh.keyPath` or `ssh.keySource` gets no saved password, passphrase or Argus key. A changed `ssh.hostKeyFingerprint` alone (the Trust flow) keeps the key and passphrase, and keeps the password only under TLS `verify`. (Task 2 tests `sameSshKeyTarget ignores the fingerprint`, `sameTarget needs the fingerprint unless TLS verifies`; Task 6 tests `POST /test pairs secrets on their targets`, `trust then rerun gets the saved Argus key`.)
2. **The bastion drops mid-session:** the console's next run, the tree's next expand and a ⎋ cancel must work after one automatic reconnect, or show the "Lost the SSH connection" copy. Nothing may hang. (Task 3 test `drop then one reconnect`, `failed reconnect rejects pending channels`; Task 4 test `onLost fires once and the next acquire opens a new tunnel`.)
3. **TLS through the tunnel still verifies the real DB host name.** `buildMysqlConfig` keeps `host`, so `servername` is the DB host and the RDS CA is picked from it, never from `127.0.0.1`. (Task 4 test `withTunnel keeps host and passes a stream`; Task 7 integration `TLS encrypt through the bastion`.)
4. **A key that can't be used:** a missing file, a directory, a file over 64 KiB, a wrong passphrase, an encrypted key with no passphrase, a public key picked by mistake. Each gives clear copy on the `ssh` step, never the file's content, and opens no network connection. (Task 3 test `key problems fail before connecting`.)
5. **Concurrent first use:** the tree pool, two consoles and a kill all start while the tunnel is still connecting. Exactly one SSH connection opens, and a close during the connect wins. (Task 4 tests `concurrent acquires share one tunnel`, `closeFor during connect ends the late tunnel`.)
6. **A service that opens its own DB connection bypasses the tunnel** — a whole export, a Submit, or (Plan 6) an agent call on an SSH source connects direct to the DB host. (Task 4 test `ssh without stream refuses to connect`; Task 6 test `each service is tunneled`.)

---

### Task 1: Add `ssh2` with no native code in the packaged app

**Files:**
- Modify: `package.json` (root `dependencies`, new `overrides`), `server/package.json` (devDependency `@types/ssh2`), `package-lock.json` (via `npm install`)
- Create: `scripts/stubs/cpu-features/package.json`, `scripts/stubs/cpu-features/index.js`
- Modify: `electron-builder.config.cjs` (`files`), `scripts/check-dep-sync.mjs` (new Check 5)

**Interfaces:**
- Produces: `ssh2` importable from server code (`import { Client, utils, type ConnectConfig } from 'ssh2'`), typed by `@types/ssh2`.

- [ ] **Step 1: Add the deps.** Root `dependencies`: `"ssh2": "^1.17.0"`. Root `overrides`: `{ "cpu-features": "file:./scripts/stubs/cpu-features" }`. The stub's `package.json` is `{ "name": "cpu-features", "version": "0.0.0-argus-stub", "main": "index.js" }`, with no `binding.gyp` and no scripts. `index.js` is `module.exports = function cpuFeatures() { throw new Error('cpu-features is stubbed in Argus'); };`. ssh2 wraps the call in try/catch. `server/package.json` devDependencies: `"@types/ssh2": "^1.15.0"`. Run `npm install --include=dev` (see memory: `NODE_ENV=production` drops devDeps).
- [ ] **Step 2: Exclude ssh2's optional binding from the bundle.** In `electron-builder.config.cjs` `files`, add `'!node_modules/ssh2/lib/protocol/crypto/build{,/**}'` after `'node_modules/**'`, with a comment: the binding is built for the system Node at `npm install` and is ABI-incompatible with Electron, so ssh2 falls back to JS.
- [ ] **Step 3: Add Check 5 to `scripts/check-dep-sync.mjs`.** It fails with a fix hint unless all of these hold: `ssh2` is in the root `dependencies`; `node_modules/cpu-features` is either **absent** or a **real directory** (`fs.lstatSync(...).isDirectory()` and not `isSymbolicLink()`: a `file:` dependency installs as a symlink out of the tree, which electron-builder can ship dangling, ruling G11) whose `package.json` has `version` `0.0.0-argus-stub`; and the `files` array exported by `electron-builder.config.cjs` contains the exclusion from Step 2. Load the config with `createRequire`.
- [ ] **Step 4: Verify.** Run `npm run check:deps`. Expected: `✔` lines including the new check. Run `npm ls cpu-features`. Expected: `cpu-features@0.0.0-argus-stub`. Run `node -e "require('ssh2'); console.log('ok')"`. Expected: `ok`. Run `npx electron-builder install-app-deps`. Expected: it exits 0 and rebuilds nothing named cpu-features. Run `ls -l node_modules/cpu-features`: if it is a symlink (npm's default `install-links=false`), Check 5 fails; then either add `install-links=true` to the root `.npmrc` so npm copies the stub, or drop the override and use a `postinstall` step in `scripts/postinstall.js` that removes `node_modules/cpu-features` (Check 5 accepts "absent"). Note the choice in the commit message. Then run `npm run package:mac` **once** and its smoke boot (ruling G11): the packaged app starts and `require('ssh2')` resolves inside it.
- [ ] **Step 5: Run `npm run verify`, then commit** (ruling G9) `chore(db): add ssh2 without native bindings in the packaged app`.

---

### Task 2: SSH data model, validation, `sameTarget`, Argus key generation

**Files:**
- Modify: `shared/src/types.ts` (Databases section)
- Modify: `server/src/persistence/DataSourceStore.ts` (`isSsh`, `strip`)
- Modify: `server/src/services/db/DataSourceService.ts`
- Modify: `server/src/routes/databases.ts` (`sameTarget` only, exported for tests)
- Create: `server/src/services/db/ssh/sshKeys.ts`
- Test: `server/src/persistence/DataSourceStore.test.ts`, `server/src/services/db/DataSourceService.test.ts`, `server/src/services/db/ssh/sshKeys.test.ts`, `server/src/routes/databases.test.ts`

**Interfaces:**
- Produces (shared, exact):
```ts
export type SshKeySource = 'file' | 'argus';
/** keySource missing = 'file'. 'file' needs keyPath; 'argus' has no keyPath and a server-set publicKey. */
export interface DataSourceSsh {
  host: string; port: number; user: string;
  keySource?: SshKeySource; keyPath?: string;
  /** OpenSSH public key of the Argus key pair. Set by the server only; ignored in input. */
  publicKey?: string;
  hostKeyFingerprint?: string;
}
/** Create/update body. `regenerateSshKey`: replace the Argus key pair on save. */
export interface DataSourceInput extends Omit<DataSource, 'id'> { password?: string; sshPassphrase?: string; regenerateSshKey?: boolean }
export type TestConnectionStepId = 'ssh' | 'sshAuth' | 'connect' | 'login' | 'query';
export interface SshHostKeyCheck { status: 'unknown' | 'mismatch'; fingerprint: string; expected?: string }
export interface TestConnectionResult { ok: boolean; steps: TestConnectionStep[]; serverVersion?: string; hostKey?: SshHostKeyCheck }
```
- Produces (server, `ssh/sshKeys.ts`): `FINGERPRINT_RE`, `hostKeyFingerprint(keyBlob: Buffer): string`, `generateArgusKeyPair(comment: string): { privateKey: string; publicKey: string }`.
- Produces (`DataSourceService`): `readArgusKey(id: string): string | null` (server-internal, never routed). `resolveSecrets` is unchanged.
- Produces (`routes/databases.ts`, both exported for tests, ruling G3):
  - `export function sameSshKeyTarget(a: DataSource, b: DataSource): boolean` — both without `ssh`, or both with it and equal `host`, `port`, `user`, `keySource ?? 'file'`, `keyPath ?? null`. The fingerprint is ignored.
  - `export function sameTarget(a: DataSource, b: DataSource): boolean` — the password target: DB `host`, `port`, `user`, `database`, `effectiveTlsMode` equal, `sameSshKeyTarget(a, b)`, **and** (`(a.ssh?.hostKeyFingerprint ?? null) === (b.ssh?.hostKeyFingerprint ?? null)` **or** `effectiveTlsMode(b) === 'verify'`).
  - 3b's `needsReconnect` (PUT) already deep-compares `ssh`, so a fingerprint, key source or key path change closes the pool and sessions; nothing to add there.

- [ ] **Step 1: Write the failing tests.**
  - `sshKeys.test.ts` `hostKeyFingerprint matches OpenSSH`: for a fixed ed25519 public key blob (generate one with `ssh-keygen` while writing the test, and paste its base64 blob and the `ssh-keygen -lf` output as constants), the result equals that `SHA256:…` string and matches `FINGERPRINT_RE`. `generateArgusKeyPair('argus-x')`: `publicKey` starts with `ssh-ed25519 ` and ends with ` argus-x`, `privateKey` contains `BEGIN OPENSSH PRIVATE KEY`, and `utils.parseKey(privateKey)` is not an `Error`.
  - `DataSourceStore.test.ts` `ssh validation`: accepts `{host,port,user,keyPath}` (legacy, no `keySource`); accepts `{…, keySource:'argus', publicKey:'ssh-ed25519 AAAA… argus-x'}`; rejects `keySource:'file'` with no or empty `keyPath`; rejects `keySource:'argus'` with a `keyPath`; rejects an unknown `keySource`; rejects `hostKeyFingerprint:'md5:aa'`; rejects a `publicKey` that does not start with `ssh-ed25519 ` or is over 1024 chars. `strip` keeps `keySource`, `publicKey` and `hostKeyFingerprint` and drops any other `ssh` key, such as `privateKey`.
  - `DataSourceService.test.ts` with `MemorySecretStore`:
    - `argus key is generated on create`: the view has `ssh.publicKey`, the store has `<id>:ssh-key` with `BEGIN OPENSSH PRIVATE KEY`, and `JSON.stringify(view)` does not contain `PRIVATE KEY`.
    - `input publicKey is ignored`: a client-sent `publicKey` is replaced by the generated one.
    - `update keeps the key unless regenerateSshKey`: same `publicKey` after a plain update, a different one and a different Keychain value with `regenerateSshKey: true`.
    - `switching to file removes <id>:ssh-key`.
    - `delete removes <id>:ssh-key`.
    - `Keychain unavailable + argus → 503`.
    - `a failed store save rolls back the generated key` (a store whose `save` rejects leaves no `<id>:ssh-key`).
  - `databases.test.ts`:
    - `sameSshKeyTarget ignores the fingerprint`: equal sources → `true`; changing any one of `ssh.host`, `ssh.port`, `ssh.user`, `ssh.keySource`, `ssh.keyPath` → `false`; adding or removing `ssh` → `false`; changing only `ssh.hostKeyFingerprint`, `ssh.publicKey`, or a DB field → `true`.
    - `sameTarget needs the fingerprint unless TLS verifies`: equal → `true`; any `sameSshKeyTarget` change → `false`; any DB target or TLS change → `false`; only the fingerprint changed → `false` with TLS `encrypt` and with `off`, `true` with TLS `verify`; `ssh.publicKey` alone → `true`.
- [ ] **Step 2: Run them.** Run `npm test -w server`. Expected: FAIL (missing module and assertions).
- [ ] **Step 3: Implement.**
  - `hostKeyFingerprint` = `'SHA256:' + createHash('sha256').update(blob).digest('base64').replace(/=+$/, '')`. `generateArgusKeyPair` uses `utils.generateKeyPairSync('ed25519', { comment })` and returns `{ privateKey: r.private, publicKey: r.public }`.
  - `DataSourceService.save`:
    - The Argus key's account `<id>:ssh-key` joins the existing write batch and rollback snapshot.
    - For `keySource:'argus'`, generate when the existing source has no `ssh.publicKey` with `keySource:'argus'`, or when `regenerateSshKey` is true. Otherwise copy the existing `publicKey`.
    - For any other `keySource`, or no `ssh`, clear the account (`''` write), but only if the existing source used `'argus'`.
    - Strip `regenerateSshKey` and the input `publicKey` before validation.
    - Generating needs `secrets.available`, else 503 with the existing `KEYCHAIN_UNAVAILABLE`.
    - `remove` also deletes `<id>:ssh-key`. `readArgusKey(id)` is `secrets().get('<id>:ssh-key')`.
  - `sameSshKeyTarget` / `sameTarget` as in Interfaces (G3).
- [ ] **Step 4: Run them.** Run `npm test -w server`, then `npm run verify`. Expected: PASS. Client type errors from the now-optional `keyPath` are fixed in `dataSourceForm.ts` (`s.keyPath ?? null`), and only there.
- [ ] **Step 5: Commit** (ruling G9, after `npm run verify`) `feat(db): ssh key sources, Argus key pair in the Keychain, host-key fields`.

---

### Task 3: `SshTunnel`: one SSH client, host-key check, channels, one reconnect

**Files:**
- Create: `server/src/services/db/ssh/errors.ts`, `server/src/services/db/ssh/lazyStream.ts`, `server/src/services/db/ssh/SshTunnel.ts`
- Modify: `server/src/services/db/ssh/sshKeys.ts` (`readPrivateKeyFile`, `assertUsableKey`)
- Create (test helper): `server/src/services/db/ssh/testSshServer.ts` (an `ssh2` `Server` for tests: generated ed25519 host key, accepts one public key, answers `tcpip` requests by connecting to a given local TCP port or rejecting, `dropAll()` destroys client sockets, `close()`)
- Test: `server/src/services/db/ssh/SshTunnel.test.ts`, `server/src/services/db/ssh/lazyStream.test.ts`, `server/src/services/db/ssh/sshKeys.test.ts`

**Interfaces:**
- Produces (`errors.ts`):
```ts
export type SshErrorCode = 'SSH_KEY' | 'SSH_UNREACHABLE' | 'SSH_HOST_KEY_UNKNOWN' | 'SSH_HOST_KEY_MISMATCH'
  | 'SSH_AUTH' | 'SSH_FORWARD' | 'SSH_LOST' | 'SSH_CLOSED';
export class SshTunnelError extends Error { constructor(readonly code: SshErrorCode, message: string, readonly hostKey?: SshHostKeyCheck) }
```
- Produces (`lazyStream.ts`): `lazyStream(open: () => Promise<Duplex>): Duplex`. Writes before `open` settles are buffered and flushed in order. Data and end flow both ways. A rejected `open` destroys the returned stream with that error. Destroying the returned stream destroys the inner one.
- Produces (`sshKeys.ts`): `readPrivateKeyFile(keyPath: string): Promise<Buffer>` (a leading `~/` expands to `os.homedir()`; the path must be absolute and a regular file of at most 65536 bytes) and `assertUsableKey(key: string | Buffer, passphrase: string | null): void`. Both throw `SshTunnelError('SSH_KEY', …)`.
- Produces (`SshTunnel.ts`):
```ts
export interface SshTunnelConfig {
  host: string; port: number; user: string;
  privateKey: string | Buffer; passphrase: string | null;
  /** null → refuse after reading the key (unknown host key). */
  expectedFingerprint: string | null;
  timeoutMs: number;
  keepaliveIntervalMs?: number; // default 15000
}
export interface SshConnectTiming { reachedMs: number; authMs: number }
export class SshTunnel {
  constructor(cfg: SshTunnelConfig, deps?: { createClient?: () => Client; onLost?: (err: SshTunnelError) => void });
  connect(): Promise<SshConnectTiming>;           // rejects SshTunnelError
  openChannel(dstHost: string, dstPort: number): Promise<Duplex>; // forwardOut under timeoutMs
  /** A Duplex usable synchronously (mysql2 `stream`): lazyStream over openChannel. */
  stream(dstHost: string, dstPort: number): Duplex;
  close(): Promise<void>;                          // never rejects; 1000 ms then destroy
}
```
- Exact copy (in `errors.ts`, as functions of the parameters shown):
  - SSH_KEY (read): `Can't read the private key file ${path}: ${reason}.`
  - SSH_KEY (parse): `Can't use the private key: the passphrase is wrong or the key format isn't supported.`
  - SSH_KEY (public key picked): `That file is a public key. Choose the private key (the file without .pub).`
  - SSH_UNREACHABLE: `Can't reach the SSH bastion at ${host}:${port}: ${reason}.`
  - SSH_HOST_KEY_UNKNOWN: `Confirm the bastion's host key first: edit the data source and run Test connection.`
  - SSH_HOST_KEY_MISMATCH: `The host key of ${host} has changed (expected ${expected}, got ${actual}). Someone could be intercepting the connection. If the bastion's key was replaced on purpose, edit the data source and trust the new key.`
  - SSH_AUTH: `The SSH bastion rejected the key for user ${user}.`
  - SSH_FORWARD: `The SSH bastion couldn't reach the database at ${dbHost}:${dbPort}: ${reason}.`
  - SSH_LOST: `Lost the SSH connection to the bastion at ${host}:${port}.`
  - SSH_CLOSED: `The SSH tunnel was closed.`

- [ ] **Step 1: Write the failing tests.** They run against `testSshServer` on `127.0.0.1:0` and a plain `net` echo server standing in for the DB. No Docker.
  - `lazyStream.test.ts`: `buffers writes until open`; `open rejection destroys with that error` (`stream.on('error')` receives the same `SshTunnelError`); `destroy before open settles destroys the inner stream`.
  - `sshKeys.test.ts` `key problems fail before connecting` (with a `createClient` spy that must not be called):
    - a missing file gives `SSH_KEY` with a message containing the path;
    - a directory gives `SSH_KEY`;
    - a 70000-byte file gives `SSH_KEY`;
    - an encrypted key with the wrong passphrase, or with none, gives the parse copy;
    - a `.pub` file's content gives the public-key copy;
    - no message contains the key's base64 body.
  - `SshTunnel.test.ts`:
    - `tunnels to the DB`: `connect()` resolves with `reachedMs <= authMs`, and `openChannel('127.0.0.1', echoPort)` echoes `ping`.
    - `unknown host key`: with `expectedFingerprint: null`, `connect()` rejects with `SSH_HOST_KEY_UNKNOWN`, and `err.hostKey` is `{ status: 'unknown', fingerprint: <server's> }`. The server saw no auth attempt.
    - `mismatched host key`: the rejection has `SSH_HOST_KEY_MISMATCH` and `hostKey.expected` is the stored value.
    - `wrong key`: `SSH_AUTH`.
    - `closed port`: `SSH_UNREACHABLE` containing `127.0.0.1:<port>`.
    - `silent server` (a TCP server that never speaks): rejects within `timeoutMs + 500` with `SSH_UNREACHABLE`.
    - `forward refused`: `openChannel` to a port the test server rejects gives `SSH_FORWARD` containing the DB host:port.
    - `forward stalls`: the server never answers the `tcpip` request, so it rejects within `timeoutMs + 500`.
    - `drop then one reconnect`: after `dropAll()`, the next `openChannel` succeeds, the server saw 2 connections, and `onLost` was not called.
    - `failed reconnect rejects pending channels`: `dropAll()` then `server.close()`, so `openChannel` rejects `SSH_LOST` and `onLost` is called exactly once.
    - `close is final`: after `close()`, `openChannel` rejects `SSH_CLOSED` and there is no reconnect.
- [ ] **Step 2: Run them.** Run `npm test -w server -- --test-name-pattern 'ssh|lazyStream|SshTunnel'`, or the whole server suite. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - `connect` calls `assertUsableKey` first. A `.pub` is detected by `/^(ssh-|ecdsa-)\S+ [A-Za-z0-9+/=]+/` on the content.
  - Then `client.connect({ host, port, username, privateKey, passphrase, readyTimeout: timeoutMs, keepaliveInterval, keepaliveCountMax: 3, hostVerifier })`. Pass no `password` and no `agent`.
  - `hostVerifier(key: Buffer)` computes `hostKeyFingerprint(key)`. It records an unknown or mismatch result and returns `false` unless the fingerprint equals `expectedFingerprint`.
  - `'handshake'` stamps `reachedMs`, and `'ready'` stamps `authMs`.
  - Error mapping: a recorded host-key result wins. Then `err.level === 'client-authentication'` → `SSH_AUTH`. Everything else before ready → `SSH_UNREACHABLE`, with `reason` = `err.message`.
  - Wrap the whole connect in `withDeadline(timeoutMs + 1000)` as a hard bound, and destroy the client on timeout.
  - Reconnect: `'close'` while not closing and after ready starts one `connect` attempt. `openChannel` calls during it wait for it. Success re-arms the next drop's retry. Failure moves the tunnel to `failed`: pending and later channels get `SSH_LOST`, and `onLost` fires once.
  - `openChannel` wraps `client.forwardOut('127.0.0.1', 0, dstHost, dstPort, cb)` in `withDeadline(timeoutMs)`. Errors map to `SSH_FORWARD`.
- [ ] **Step 4: Run them.** Run `npm test -w server`. Expected: PASS. Then run `npm run verify`.
- [ ] **Step 5: Commit** (ruling G9, after `npm run verify`) `feat(db): SshTunnel with host-key trust, keepalive and one reconnect`.

---

### Task 4: `TunnelManager` and `withTunnel`: pools, sessions and kills through the tunnel

**Files:**
- Modify: `server/src/services/db/drivers/types.ts` (`DbConnectOptions`), `server/src/services/db/drivers/mysql.ts` (`buildMysqlConfig`)
- Create: `server/src/services/db/ssh/TunnelManager.ts`, `server/src/services/db/ssh/withTunnel.ts`
- Test: `server/src/services/db/ssh/TunnelManager.test.ts`, `server/src/services/db/ssh/withTunnel.test.ts`, `server/src/services/db/drivers/mysql.test.ts`

**Interfaces:**
- Consumes: `SshTunnel`, `SshTunnelError` (Task 3).
- Produces (`drivers/types.ts`, added to `DbConnectOptions`):
```ts
/** Reach the DB through this bastion (withTunnel turns it into `stream`). */
ssh?: DbSshTarget;
/** mysql2 `stream` factory: one Duplex per MySQL connection. Set only by withTunnel. */
stream?: () => Duplex;

export interface DbSshTarget {
  dataSourceId: string;
  /** Tunnels are shared by key: dataSourceId + host, port, user, keySource, keyPath, hostKeyFingerprint. */
  shareKey: string;
  host: string; port: number; user: string;
  hostKeyFingerprint: string | null;
  /** Reads the private key when a tunnel opens (the file, or the Argus key from the Keychain). */
  loadKey: () => Promise<string | Buffer>;
  passphrase: string | null;
}
```
- Produces (`TunnelManager.ts`):
```ts
export interface TunnelLease { stream(dstHost: string, dstPort: number): Duplex; release(): void }
export class TunnelManager {
  constructor(deps?: { open?: (cfg: SshTunnelConfig, onLost: (e: SshTunnelError) => void) => SshTunnel; onLost?: (dataSourceId: string) => void; idleMs?: number /* default TUNNEL_IDLE_MS = 30000 (G18) */ });
  acquire(target: DbSshTarget, timeoutMs: number): Promise<TunnelLease>; // rejects SshTunnelError
  closeFor(dataSourceId: string): Promise<void>;
  closeAll(): Promise<void>;
}
```
- Produces (`withTunnel.ts`, ruling G12): `withTunnel<D extends Partial<DbDriver>>(base: D, tunnels: Pick<TunnelManager, 'acquire'>): D` — wraps whichever of `connect`, `openPool`, `openSession` the base has, so the wiring's `Pick<DbDriver, 'openPool' | 'openSession'>` type-checks.
- Produces (`limits.ts`): `TUNNEL_IDLE_MS = 30000`.

- [ ] **Step 1: Write the failing tests.** Use a fake `SshTunnel` (via `open`) and a fake base driver.
  - `mysql.test.ts`, `buildMysqlConfig passes stream and keeps host`: with `{ host: 'db.rds.amazonaws.com', tls: 'verify', stream }`, the result has `host === 'db.rds.amazonaws.com'`, `stream === stream` and the RDS `ssl.ca`. Without `stream`, the result has no `stream` key. `ssh without stream refuses to connect` (G1): `buildMysqlConfig({ …, ssh: target })` with no `stream` throws, and `openPool` / `openSession` / `connect` with such options reject before any socket opens.
  - `TunnelManager.test.ts`:
    - `unknown host key never opens`: a target with `hostKeyFingerprint: null` rejects `SSH_HOST_KEY_UNKNOWN`, and `open` was not called.
    - `concurrent acquires share one tunnel`: 3 parallel acquires call `open` once.
    - `last release closes the tunnel after the idle delay` (G18, `idleMs: 30`): `close` is not called after the 2nd `release`, nor right after the 3rd; it is called once ~30 ms after the 3rd. A double `release` of one lease counts once.
    - `an acquire inside the idle delay reuses the tunnel`: `open` is still called once and the idle close is cancelled.
    - `closeFor and closeAll are immediate`: with a tunnel idling, `closeFor(id)` / `closeAll()` call `close` at once.
    - `a different shareKey opens a second tunnel`.
    - `closeFor during connect ends the late tunnel`: the pending acquires reject `SSH_CLOSED` and the fake's `close` is called.
    - `a failed connect is not cached`: the next acquire calls `open` again.
    - `onLost fires once and the next acquire opens a new tunnel`.
    - `loadKey failure rejects SSH_KEY`.
  - `withTunnel.test.ts`:
    - `withTunnel keeps host and passes a stream`: `openPool`, `openSession` and `connect` each reach the base with the same `host` and a `stream` function. Calling it returns the lease's stream for `(opts.host, opts.port)`.
    - `no ssh → base called with the same object`.
    - `release on close`: `pool.close()`, `session.close()`, `session.destroy()` and `connection.close()` each release exactly once, even when called twice.
    - `release when the base rejects`.
    - `the kill path is tunneled`: a `createDbWiring` built with `withTunnel(fakeBase, tunnels)` and an ssh target. A console kill (`consoles` → `kill` → `connections.use` → pool) reaches the base `openPool` with a `stream`.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement.**
  - `buildMysqlConfig` adds `...(opts.stream ? { stream: opts.stream } : {})` and touches nothing else.
  - `TunnelManager` follows `ConnectionManager`'s entry/generation pattern: one entry per `shareKey` (pending promise, tunnel, refs, gen, idle timer). `acquire` refuses a null fingerprint before `loadKey`. A close during connect wins. Refs reaching 0 arm an `idleMs` timer (unref'd) that closes the tunnel; an acquire clears it.
  - `buildMysqlConfig` throws `Error('An SSH data source needs its tunnel.')` when `opts.ssh` is set and `opts.stream` is not (G1).
  - The `onLost` passed to each `SshTunnel` deletes the entry if it is current, then calls `deps.onLost(dataSourceId)`.
  - `withTunnel` acquires a lease with `opts.connectTimeoutMs`, then calls the base with `{ ...opts, stream: () => lease.stream(opts.host, opts.port) }`. It wraps `close`/`destroy` to release once.
- [ ] **Step 4: Run them.** Run `npm test -w server`, then `npm run verify`. Expected: PASS.
- [ ] **Step 5: Commit** (ruling G9, after `npm run verify`) `feat(db): shared per-source tunnel for pools, sessions and kills`.

---

### Task 5: Test connection reports each hop

**Files:**
- Modify: `server/src/services/db/testConnection.ts`
- Test: `server/src/services/db/testConnection.test.ts`

**Interfaces:**
- Consumes: `SshTunnel` (Task 3), `DbConnectOptions.stream` (Task 4).
- Produces:
```ts
export interface TestSecrets { password: string | null; sshPassphrase?: string | null; /** Argus key, or null when none is saved for this target. */ sshKey?: string | null }
export function testConnection(
  ds: DataSource, secrets: TestSecrets, driver: Pick<DbDriver, 'connect'>,
  openTunnel?: (cfg: SshTunnelConfig) => SshTunnel,
): Promise<TestConnectionResult>;
```
- Exact copy: `Save the data source to create its key, then add the public key to the bastion.` This is the `ssh` step error when `keySource` is `'argus'` and `sshKey` is null.

- [ ] **Step 1: Write the failing tests.** Use a fake tunnel and fake driver.
  - `no ssh: steps unchanged` (`connect`, `login`, `query`, as today).
  - `all hops ok`: the steps are `ssh, sshAuth, connect, login, query`, all ok. The driver got `host === ds.host` and a `stream`. The tunnel was closed.
  - `unknown host key`: the steps are `[ssh ✗]`, `result.hostKey` is `{ status: 'unknown', fingerprint }`, and the driver was not called.
  - `mismatch`: `hostKey.status === 'mismatch'` and `expected` is set.
  - `auth rejected`: `[ssh ✓, sshAuth ✗]`.
  - `bastion unreachable`: `[ssh ✗]` with the `SSH_UNREACHABLE` copy.
  - `forward refused`: the driver rejects with an `SSH_FORWARD` error, giving `[ssh ✓, sshAuth ✓, connect ✗]` with that copy.
  - `argus key not saved`: `[ssh ✗]` with the exact copy above, and the tunnel was not opened. (After Trust host key on a saved source the route still passes the saved key, Task 6, G3, so this copy appears only for an unsaved source or a changed key target.)
  - `file key read with ~ path`: `readPrivateKeyFile` is called with `ds.ssh.keyPath`.
  - `the password never appears`: with password `hunter2`, a driver error containing it is redacted (existing behaviour, now on the ssh path).
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement.**
  - Load the key: `readPrivateKeyFile(keyPath)` for `'file'`, or `secrets.sshKey` for `'argus'`. A key failure gives `ssh ✗` before any network.
  - Open the tunnel with `expectedFingerprint: ds.ssh.hostKeyFingerprint ?? null` and `timeoutMs: connectTimeoutMs`. Map an `SshTunnelError` from `connect()` to steps by code. `SSH_AUTH` gives `ssh ✓ (reachedMs)` and `sshAuth ✗`. Every other code gives `ssh ✗`, and copies `err.hostKey` to `result.hostKey`.
  - Then run the existing DB phases with `{ ...connectOptionsFor(ds, password), stream: () => tunnel.stream(ds.host, ds.port) }`.
  - Always `await tunnel.close()` in `finally`.
- [ ] **Step 4: Run them.** Run `npm test -w server`, then `npm run verify`. Expected: PASS.
- [ ] **Step 5: Commit** (ruling G9, after `npm run verify`) `feat(db): per-hop SSH steps in Test connection`.

---

### Task 6: Wire it in: resolve, routes, lifecycle

**Files:**
- Modify: `server/src/services/db/connectOptions.ts` (add `sshTargetFor`)
- Modify: `server/src/services/db/dbWiring.ts`, `server/src/index.ts`, `server/src/routes/databases.ts`
- Test: `server/src/services/db/connectOptions.test.ts`, `server/src/services/db/dbWiring.test.ts`, `server/src/routes/databases.test.ts`, `server/src/persistence/DataSourceStore.test.ts` (`strip` drops `publicKey` on the test path)

**Interfaces:**
- Consumes: `TunnelManager`, `withTunnel` (Task 4), `testConnection` + `TestSecrets` (Task 5), `readArgusKey`, `sameTarget` (Task 2).
- Produces:
  - `sshTargetFor(ds: DataSource, secrets: { sshPassphrase: string | null; argusKey: () => string | null }): DbSshTarget | undefined`
  - `DbWiringDeps` gains `openTunnel?: (cfg: SshTunnelConfig, onLost: (e: SshTunnelError) => void) => SshTunnel` (tests only). `createDbWiring` builds the one `TunnelManager` itself, with `onLost: (id) => close that source's pool, console sessions and exports (exports.closeForDataSource, G5), then emit changed`. **Its first line after building `tunnels` is `const driver = withTunnel(deps.driver, tunnels)`, and that `driver` is the only one passed on: to `ConnectionManager`, `ConsoleService`, `ExportService`, `ChangesetService` (and, in Plan 6, `AgentDbService`). No service receives `deps.driver` (ruling G1).** It returns `tunnels` with the rest. `dbWiring` is the only owner of `closeFor`/`closeAll`.
  - `applyBeta` (beta off) and `closeDbConnections` close consoles, connections, `exports.closeAll()`, `changes.closeAll()`, then **last** `tunnels.closeAll()` (ruling G5; Plan 6 inserts `agent.closeAll()` before the tunnels).
  - The test route's `meta` (body `TARGET_FIELDS` over the saved source) is passed through `DataSourceStore`'s `strip` and then has `ssh.publicKey` deleted before `testConnection` sees it (ruling G10).
  - Secrets for `POST /test` follow G3: saved passphrase and Argus key when `sameSshKeyTarget(saved, meta)`; saved password when `sameTarget(saved, meta)`.
  - `DatabaseRouteDeps.testConnection` becomes `(ds: DataSource, secrets: TestSecrets) => Promise<TestConnectionResult>`, and `service` adds `'readArgusKey'` to its `Pick`.

- [ ] **Step 1: Write the failing tests.**
  - `connectOptions.test.ts`:
    - `sshTargetFor` is `undefined` without `ssh`.
    - The `shareKey` differs when any of `host`, `port`, `user`, `keySource`, `keyPath` or `hostKeyFingerprint` differs, and is equal otherwise.
    - For `'argus'`, `loadKey` calls `argusKey` lazily: not when `sshTargetFor` runs, only when `loadKey()` is awaited. With no key saved, it rejects `SSH_KEY` with the Task 5 copy.
  - `dbWiring.test.ts`:
    - `beta off closes everything, tunnels last` (call order recorded): consoles, connections, exports, changes, tunnels. Plan 6 Task 4 inserts agent before tunnels in this same test.
    - `onLost closes that source's pool, sessions and exports and emits db:changed`. Build the wiring with a fake `openTunnel`, open a pool through an ssh target and start a whole export, then call the `onLost` the fake received: `exports.closeForDataSource(id)` ran, the export ends `cancelled`.
    - `each service is tunneled` (ruling G1; this plan owns it): build the wiring with a recording fake base driver, a fake `openTunnel`, and a `resolve` returning an ssh target. Then (a) acquire a pool through `connections`, (b) run a console statement through `consoles`, (c) start a whole export through `exports`, (d) submit a one-row changeset through `changes`, (e) send a console kill. Each call reaches the base `openPool` / `openSession` with `opts.stream` a function and `opts.host` the real DB host; the base is never called with `ssh` set and no `stream`. The test keeps a table `[service, how to drive it]` so Plan 6 adds one row for `agent`.
  - `databases.test.ts`:
    - `POST /test pairs secrets on their targets` (G3): for each change of `ssh.host`, `ssh.port`, `ssh.user`, `ssh.keySource` or `ssh.keyPath`, the fake `testConnection` receives `password: null`, `sshPassphrase: null` and `sshKey: null`. A change of only `ssh.hostKeyFingerprint` gives the saved `sshPassphrase` and `sshKey`, and `password: null` with TLS `encrypt` but the saved password with TLS `verify`. With no change it receives all three saved values. A body `sshPassphrase` or `password` string is used as typed.
    - `trust then rerun gets the saved Argus key` (G3): a saved Argus-key source with no fingerprint; the first test body has none, the second carries the fingerprint the first returned; the second call's `sshKey` is the saved key.
    - `body publicKey never reaches testConnection` (G10): a body `ssh.publicKey: 'ssh-ed25519 AAAA evil'` or `regenerateSshKey: true` → `testConnection` gets a `ds.ssh` with no `publicKey` key and no `regenerateSshKey`.
    - The response JSON never contains `PRIVATE KEY`.
  - Extend the existing exposure, renderer-secret (3b Task 0) and beta tests to `POST /test` with an `ssh` body. There are no new routes.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement.**
  - `resolve` adds `ssh: sshTargetFor(ds, { sshPassphrase: dataSourceService.resolveSecrets(id).sshPassphrase, argusKey: () => dataSourceService.readArgusKey(id) })`.
  - The route builds `meta` from `TARGET_FIELDS`, normalizes it with `strip` and deletes `meta.ssh?.publicKey` (G10). It builds `TestSecrets`: `sshPassphrase` and `sshKey` from the saved source when `sameSshKeyTarget(saved, meta)`, `password` when `sameTarget(saved, meta)`; otherwise null (G3). A typed body `password` or `sshPassphrase` always wins.
  - `POST /:id/test` passes all three saved values.
  - Production `testConnection` is `(ds, s) => testConnection(ds, s, mysqlDriver)`. The test path opens its own tunnel inside `testConnection`.
  - `closeDbConnections` in `index.ts` follows the G5 order: consoles, connections, exports, changes, then `dbWiring.tunnels.closeAll()`.
  - `createDbWiring`'s `deps.driver` type stays `Pick<DbDriver, 'openPool' | 'openSession'>`; `withTunnel`'s generic (Task 4, G12) returns the same type.
- [ ] **Step 4: Run them.** Run `npm test -w server`, then `npm run verify`. Expected: PASS.
- [ ] **Step 5: Commit** (ruling G9, after `npm run verify`) `feat(db): route every database service and tests through the SSH tunnel`.

---

### Task 7: Opt-in integration test against a real sshd

**Files:**
- Create: `server/test/ssh-it/Dockerfile`, `scripts/ssh-it.sh`
- Create: `server/src/services/db/ssh/ssh.integration.test.ts`

**Interfaces:**
- Consumes: `mysqlDriver`, `withTunnel`, `TunnelManager`, `testConnection`, `hostKeyFingerprint`.
- Env (all required, else every test skips): `ARGUS_TEST_SSH` (`127.0.0.1:2222`), `ARGUS_TEST_SSH_USER` (`argus`), `ARGUS_TEST_SSH_KEY` (path of the private key), `ARGUS_TEST_SSH_DB_URL` (`mysql://root:<pw>@argus-sdd-mysql8:3306`: the DB as the **bastion** sees it).

- [ ] **Step 1: Write the container setup.**
  - The `Dockerfile` is `FROM alpine:3.20`. It runs `apk add --no-cache openssh` and `ssh-keygen -A`, creates user `argus` with a locked password, and copies `authorized_keys` from the build context. The command is `/usr/sbin/sshd -D -e -p 2222 -o AllowTcpForwarding=yes -o PasswordAuthentication=no -o PermitRootLogin=no`.
  - `scripts/ssh-it.sh up`:
    - creates network `argus-ssh-it` if it is missing;
    - runs `docker network connect argus-ssh-it argus-sdd-mysql8` (ignoring "already connected");
    - generates `$TMPDIR/argus-ssh-it/id_ed25519` with `ssh-keygen -t ed25519 -N ''` if it is missing;
    - builds the image with that `.pub` as `authorized_keys`;
    - runs `argus-sdd-sshd` on `argus-ssh-it` with `-p 127.0.0.1:2222:2222`;
    - prints the four `export` lines.
  - `scripts/ssh-it.sh down` removes the sshd container and disconnects the network, and leaves the MySQL container running.
- [ ] **Step 2: Write the tests**, each `{ skip: !env }`:
  - `testConnection through the bastion`: TLS `encrypt` (MySQL 8.4's auto-generated certificate; a non-loopback host with TLS off can't do `caching_sha2` full auth). The first run gives `hostKey.status === 'unknown'`. A second run with that fingerprint gives all 5 steps ok and a `serverVersion`.
  - `pool, session and kill through one tunnel`: `withTunnel(mysqlDriver, tunnels)` opens a pool and a session for the same target, and the `TunnelManager`'s injected `open` (wrapping the real `SshTunnel`) is called once (a second session opened within `TUNNEL_IDLE_MS` of the first closing also reuses it, G18). `SELECT SLEEP(30)` on the session is stopped by `KILL QUERY` sent through the pool within 5 s.
  - `TLS encrypt through the bastion`: `SHOW STATUS LIKE 'Ssl_cipher'` on the session is non-empty.
  - `DB unreachable from the bastion`: DB host `argus-sdd-nope` gives `connect ✗` with copy starting `The SSH bastion couldn't reach the database at argus-sdd-nope:3306`.
  - `wrong host key`: a stored fingerprint that doesn't match gives `ssh ✗`, `hostKey.status === 'mismatch'`.
- [ ] **Step 3: Run them.** Run `scripts/ssh-it.sh up`, export the lines it prints, then `npm test -w server -- --test-name-pattern 'ssh integration'`. Expected: PASS. Without the env set: SKIP.
- [ ] **Step 4: Run `npm run verify`, then commit** (ruling G9; test-only) `test(db): opt-in sshd integration test for the tunnel`.

---

### Task 8: Data source sheet SSH section, key picker, host-key trust, status hop

**Files:**
- Modify: `client/src/app/database/dataSourceForm.ts`, `client/src/app/database/DataSourceSheet.tsx`, `client/src/app/database/DatabaseSurface.tsx` (status row), `client/src/utils/platform.ts` (bridge type)
- Modify: `electron/src/preload.ts`, `electron/src/main.ts` (IPC `db:pick-ssh-key`)
- Test: `client/src/app/database/dataSourceForm.test.ts`, `client/src/app/database/DataSourceSheet.test.tsx`, `client/src/app/database/DatabaseSurface.test.tsx`

**Interfaces:**
- Consumes: shared types from Task 2, and `TestConnectionResult.hostKey`.
- Produces:
  - Electron: `contextBridge.exposeInMainWorld('electronDatabases', { pickSshKeyFile: () => ipcRenderer.invoke('db:pick-ssh-key') })` (a separate key from 3b Task 0's `electronDbAuth`). Main answers `string | null` (a path only, never file content). It uses `showOpenDialog` with `properties: ['openFile', 'showHiddenFiles']` and `defaultPath: ~/.ssh`, sends to the requesting window, and is refused for senders that are not app windows (same check as `settingsSender`).
  - `platform.ts`: `export interface ElectronDatabasesBridge { pickSshKeyFile(): Promise<string | null> }`.
  - `DataSourceForm` gains:
    ```ts
    useSsh: boolean; sshHost: string; sshPort: string; sshUser: string; keySource: SshKeySource; keyPath: string;
    sshPassphrase: string; clearSshPassphrase: boolean; regenerateSshKey: boolean; hostKeyFingerprint?: string; publicKey?: string;
    ```
    It drops the carried-through `ssh?` field. `sshPort` defaults to `'22'`, and `keySource` defaults to `'file'`.
  - `trustHostKey(form: DataSourceForm, fingerprint: string): DataSourceForm`.
  - `needsSecretsToTest(form, saved): boolean` replaces `needsPasswordToTest`, mirroring the server's G3 pairing: true when a saved password exists, the form's password target differs from the saved one (`sameTarget` rules: DB fields, TLS, SSH key target, and the fingerprint unless TLS is `verify`) and no password was typed; or when a saved passphrase exists, the SSH key target (`host`, `port`, `user`, `keySource`, `keyPath`) changed and no passphrase was typed. A fingerprint change alone never asks for the passphrase or the Argus key.
- Exact copy:
  - Group label: `SSH tunnel`. Toggle label: `Use SSH tunnel`. Fields: `Bastion host`, `Port`, `User`, `Key` (Segmented `Key file` / `Argus key`), `Private key file` (+ button `Choose…`), `Passphrase` (placeholder `Saved in Keychain` when one is saved).
  - Argus key, saved: label `Public key`, then the key in a mono read-only box, then button `Copy`, then hint `Add this line to ~/.ssh/authorized_keys for ${sshUser} on the bastion.`, then link button `Create a new key pair`. The link sets `regenerateSshKey`, and its hint reads `A new key pair is created when you save. The old key stops working.`
  - Argus key, unsaved: hint `Argus creates a key pair when you save. Then copy its public key to the bastion.`
  - Step labels: `ssh: 'Reach the SSH bastion'`, `sshAuth: 'SSH key accepted'`. Failure titles: `ssh: 'Couldn’t reach the SSH bastion'`, `sshAuth: 'The bastion rejected the key'`.
  - Unknown host key: `First connection to ${sshHost}. Trust it only if its host key fingerprint is:` then the mono fingerprint, then button `Trust host key`.
  - Mismatch: `The host key of ${sshHost} has changed. Someone could be intercepting the connection.`, then `Expected` and `Got` mono lines, then danger button `Trust new key`.
  - Status row prefix with SSH: `SSH ${sshUser}@${sshHost}:${sshPort} → ` before the existing `user@host:port · …` text.

- [ ] **Step 1: Write the failing tests.**
  - `dataSourceForm.test.ts`:
    - `toInput with ssh file` gives `ssh: { host, port: 22, user, keySource: 'file', keyPath }` and no `publicKey`.
    - `toInput with argus` has no `keyPath`, and `regenerateSshKey` appears only when set.
    - `useSsh off` gives no `ssh`.
    - `formFromView` round-trips a legacy `{ keyPath }` as `keySource: 'file'`.
    - `validateForm`: with `useSsh`, the bastion host, the user and (for file) the key file are required, and the port is 1–65535.
    - `trustHostKey` sets the fingerprint.
    - `needsSecretsToTest` is true when only `sshHost` changed on a source with a saved passphrase; after `trustHostKey` on a saved source it is false for the passphrase / Argus key, true for a saved password under TLS `encrypt`, and false under TLS `verify` (G3).
    - A passphrase typed or `clearSshPassphrase` maps to `sshPassphrase` exactly like the password today.
  - `DataSourceSheet.test.tsx` (mock `api`):
    - `Choose… fills the key path` with `window.electronDatabases.pickSshKeyFile` stubbed to return `/Users/x/.ssh/id_ed25519`.
    - `public key Copy` calls `navigator.clipboard.writeText` with the exact `publicKey`.
    - `unknown host key → Trust host key reruns the test with the fingerprint` (the second `testDataSourceInput` body has `ssh.hostKeyFingerprint`), and for a saved Argus-key source the rerun is sent without asking for anything (the server pairs the key on the key target, G3).
    - `mismatch shows Expected/Got and a danger Trust new key`.
    - `5 hop rows render with their labels`.
  - `DatabaseSurface.test.tsx`: `status row shows the SSH hop` (`SSH jump@bastion:22 → app@db:3306`).
- [ ] **Step 2: Run them.** Run `npm test -w client`. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - Add the bridge and IPC. The sheet shows `Choose…` only when `window.electronDatabases` exists.
  - Dialog order (ruling G13): General (… Read only), then Agent access (added by Plan 6 between Read only and SSH tunnel), then SSH tunnel, then Test connection. In this plan the SSH group sits directly under Read only and above Test connection.
  - The host-key panel renders inside `TestResult` when `result.hostKey` is set.
  - Keep hover background-only, and use layout primitives (`argus/no-raw-style-scale`).
  - Feedback: a copied public key shows the existing success toast (`toast.success('Public key copied')`, or the project's equivalent).
- [ ] **Step 4: Run them.** Run `npm test -w client && npm run test:electron`, then `npm run verify`. Expected: PASS. Manual check in `npm run dev` against the Task 7 sshd: create a source with `Argus key` and Save. Copy the public key into the container (`docker exec -i argus-sdd-sshd sh -c 'cat >> /home/argus/.ssh/authorized_keys'`). Run Test connection, Trust host key, Save, then expand the tree and run a console query.
- [ ] **Step 5: Commit** (ruling G9, after `npm run verify`) `feat(db): SSH section in the data source sheet with host-key trust`.

---

## Self-review notes

- Spec coverage:
  - "In-process with ssh2": Tasks 3 and 4 (the local port is replaced; see Decisions).
  - Key file and Keychain passphrase: Tasks 2, 3 and 5.
  - Host key first-use trust, stored, mismatch refused: Tasks 3, 5 and 8.
  - Keepalive and one reconnect: Task 3.
  - Status bar hop: Task 8.
  - TLS `servername` through the tunnel: Tasks 4 and 7.
  - Per-hop Test connection: Task 5.
  - Dialog SSH section with picker and passphrase: Task 8.
  - Root deps and check:deps: Task 1.
  - ssh2 server-mode test server: Task 3.
  - Deleting a data source deletes its Keychain items, including the new `<id>:ssh-key`: Task 2.
- Carries from earlier plans: `sameTarget` / `sameSshKeyTarget` with the G3 pairing (Tasks 2, 6 and 8). `host` unchanged with `stream` (Task 4). Pool, sessions and side KILL tunneled (Task 4 test `the kill path is tunneled`, Task 7). One shared reconnecting client closed with the pools and sessions, under deadlines (Tasks 3, 4 and 6).
- Cross-plan rulings: G1 (Global Constraints; Task 4 `ssh without stream refuses to connect`; Task 6 single wrap + `each service is tunneled`), G3 (Global Constraints; Task 2 `sameSshKeyTarget` / `sameTarget`; Task 6 `POST /test pairs secrets on their targets`, `trust then rerun gets the saved Argus key`; Task 8 `needsSecretsToTest`), G5 (Task 6 close order and `onLost` exports), G9 (every task's commit step), G10 (Task 6 `body publicKey never reaches testConnection`), G11 (Task 1 Check 5 + `package:mac` smoke boot), G12 (Task 4 `withTunnel` generic), G13 (Task 8 dialog order; 3b's `needsReconnect` covers ssh), G18 (Task 4 idle delay tests).
