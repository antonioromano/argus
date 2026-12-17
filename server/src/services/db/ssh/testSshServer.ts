// Test helper only: an in-process SSH bastion for SshTunnel tests. Never imported by app code.
import net from 'net';
import ssh2 from 'ssh2';
import type { AuthContext, Connection } from 'ssh2';
import { hostKeyFingerprint } from './sshIdentity.js';

export interface TestSshServer {
  readonly port: number;
  /** The OpenSSH SHA256 fingerprint of this server's host key. */
  readonly hostKeyFingerprint: string;
  /** TCP connections accepted so far. */
  readonly connections: number;
  /** Authentication requests seen so far (any method). */
  readonly authAttempts: number;
  /** A `tcpip` request to one of these ports is never answered. */
  readonly stallPorts: Set<number>;
  /** While true, new TCP connections are held open and never spoken to (no SSH banner). */
  holdNew: boolean;
  /** New connections get a fresh host key from now on (existing ones keep theirs). */
  rotateHostKey(): void;
  /** Destroy every open client socket. The server keeps listening. */
  dropAll(): void;
  /** Destroy every socket and stop listening. */
  close(): Promise<void>;
}

/**
 * An `ssh2` server on 127.0.0.1:0 with a generated ed25519 host key. It accepts only
 * `clientPublicKey` (an `ssh-ed25519 AAAA…` line). A `tcpip` request connects to the requested
 * local port, or is rejected when that connect fails.
 */
export async function startTestSshServer(opts: { clientPublicKey: string }): Promise<TestSshServer> {
  const newHostKey = (): { pem: string; fingerprint: string } => {
    // ssh2's keygen sometimes emits an unparsable ed25519 key (see generateArgusKeyPair): retry.
    for (;;) {
      const pem = ssh2.utils.generateKeyPairSync('ed25519').private;
      const parsed = ssh2.utils.parseKey(pem);
      if (!(parsed instanceof Error) && !Array.isArray(parsed)) return { pem, fingerprint: hostKeyFingerprint(parsed.getPublicSSH()) };
    }
  };
  let host = newHostKey();
  const allowed = ssh2.utils.parseKey(opts.clientPublicKey);
  if (allowed instanceof Error || Array.isArray(allowed)) throw new Error('bad client public key');
  const allowedBlob = allowed.getPublicSSH();

  const sockets = new Set<net.Socket>();
  const stallPorts = new Set<number>();
  let connections = 0;
  let authAttempts = 0;

  const onClient = (client: Connection) => {
    client.on('error', () => {});
    client.on('authentication', (ctx: AuthContext) => {
      authAttempts++;
      if (ctx.method === 'publickey' && ctx.key.algo === allowed.type && ctx.key.data.equals(allowedBlob)) {
        if (!ctx.signature) return ctx.accept();
        if (ctx.blob && allowed.verify(ctx.blob, ctx.signature, ctx.hashAlgo) === true) return ctx.accept();
      }
      ctx.reject(['publickey']);
    });
    client.on('ready', () => {
      client.on('tcpip', (accept, reject, info) => {
        if (stallPorts.has(info.destPort)) return;
        const up = net.connect(info.destPort, '127.0.0.1');
        sockets.add(up);
        up.on('close', () => sockets.delete(up));
        let accepted = false;
        up.once('connect', () => {
          accepted = true;
          const ch = accept();
          ch.on('error', () => {});
          ch.pipe(up).pipe(ch);
        });
        up.on('error', () => {
          if (!accepted) reject();
        });
      });
    });
  };
  let ssh = new ssh2.Server({ hostKeys: [host.pem] }, onClient);

  const srv = net.createServer((sock) => {
    connections++;
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
    sock.on('error', () => {});
    if (!api.holdNew) ssh.injectSocket(sock);
  });
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const port = (srv.address() as net.AddressInfo).port;

  const api: TestSshServer = {
    port,
    get hostKeyFingerprint() { return host.fingerprint; },
    get connections() { return connections; },
    get authAttempts() { return authAttempts; },
    stallPorts,
    holdNew: false,
    rotateHostKey() {
      host = newHostKey();
      ssh = new ssh2.Server({ hostKeys: [host.pem] }, onClient);
    },
    dropAll() {
      for (const s of sockets) s.destroy();
    },
    close() {
      return new Promise<void>((resolve) => {
        srv.close(() => resolve());
        for (const s of sockets) s.destroy();
      });
    },
  };
  return api;
}
