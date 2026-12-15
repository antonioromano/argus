import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DataSource } from '@argus/shared';
import { mysqlDriver } from './drivers/mysql.js';
import { ConnectionManager } from './ConnectionManager.js';
import { AGENT_MESSAGES, AgentDbError, AgentDbService } from './AgentDbService.js';

/** Opt-in: a throwaway MySQL 8 server, e.g. mysql://root:<pw>@127.0.0.1:33306/db. */
const url = process.env.ARGUS_TEST_MYSQL_URL;

test('agent integration: caps, READ ONLY backstop, writes', { skip: !url, timeout: 60000 }, async (t) => {
  const u = new URL(url!);
  const opts = {
    host: u.hostname, port: Number(u.port || 3306), user: decodeURIComponent(u.username),
    password: decodeURIComponent(u.password) || null, tls: 'off' as const, connectTimeoutMs: 10000,
  };
  const schema = `argus_it_a_${process.pid}`;
  const side = await mysqlDriver.connect(opts); // setup, checks and the KILL side connection
  const sources: DataSource[] = [{
    id: 'rw', name: 'RW', engine: 'mysql', host: opts.host, port: opts.port, user: opts.user, color: 'none',
    readOnly: false, agentAccess: 'readwrite', database: schema,
  }];
  const resolve = (id: string) => (sources.some((s) => s.id === id) ? { ...opts, database: schema } : null);
  const connections = new ConnectionManager({ driver: mysqlDriver, resolve });
  const history: unknown[] = [];
  const make = (timeoutMs?: number) => new AgentDbService({
    isEnabled: () => true,
    dataSources: () => sources,
    resolve,
    driver: mysqlDriver,
    connections,
    kill: async (_ds, threadId) => { await side.query(`KILL QUERY ${Number(threadId)}`); },
    history: { append: async (e) => { history.push(e); } },
    requestWrite: () => undefined,
    onWrite: () => {},
    timeoutMs,
  });
  const svc = make();
  const caller = { sessionId: 's1', name: 'IT' };
  const count = async (table: string): Promise<number> => {
    const r = (await side.query(`SELECT COUNT(*) AS n FROM \`${schema}\`.\`${table}\``)) as Array<{ n: number }>;
    return Number(r[0].n);
  };
  try {
    await side.query(`DROP DATABASE IF EXISTS \`${schema}\``);
    await side.query(`CREATE DATABASE \`${schema}\``);
    await side.query(`CREATE TABLE \`${schema}\`.t (id INT PRIMARY KEY, v INT NOT NULL)`);
    await side.query(`CREATE TABLE \`${schema}\`.log (id INT AUTO_INCREMENT PRIMARY KEY)`);
    const values = Array.from({ length: 300 }, (_, i) => `(${i + 1}, 0)`).join(',');
    await side.query(`INSERT INTO \`${schema}\`.t VALUES ${values}`);

    const all = await svc.query(caller, 'rw', 'SELECT * FROM t');
    assert.equal(all.kind, 'rows');
    if (all.kind === 'rows') {
      assert.equal(all.rowCount, 200);
      assert.equal(all.more, true);
      assert.deepEqual(all.columns, ['id', 'v']);
    }

    // A stored function with side effects classifies as a read (F19): the READ ONLY session refuses it.
    let haveFunction = true;
    try {
      await side.query('SET GLOBAL log_bin_trust_function_creators = 1').catch(() => {});
      await side.query(`CREATE FUNCTION \`${schema}\`.bump() RETURNS INT MODIFIES SQL DATA BEGIN INSERT INTO \`${schema}\`.log () VALUES (); RETURN 1; END`);
    } catch (err) {
      haveFunction = false;
      t.diagnostic(`CREATE FUNCTION refused, READ ONLY backstop sub-case skipped: ${(err as Error).message}`);
    }
    if (haveFunction) {
      await assert.rejects(svc.query(caller, 'rw', 'SELECT bump()'), (e: unknown) => {
        assert.ok(e instanceof AgentDbError);
        assert.match(e.message, /READ ONLY/i);
        return true;
      });
      assert.equal(await count('log'), 0, 'nothing was written');
    }

    const upd = await svc.execute(caller, 'rw', 'UPDATE t SET v = v + 1 WHERE id = 1');
    assert.equal(upd.kind, 'ok');
    if (upd.kind === 'ok') assert.equal(upd.affectedRows, 1);

    const short = make(1000);
    const t0 = Date.now();
    await assert.rejects(short.query(caller, 'rw', 'SELECT SLEEP(5)'), (e: unknown) => {
      assert.ok(e instanceof AgentDbError);
      assert.equal(e.message, AGENT_MESSAGES.timeout);
      return true;
    });
    assert.ok(Date.now() - t0 < 4000, 'stopped well before SLEEP(5) ends');
    await new Promise((r) => setTimeout(r, 2000));
    const procs = (await side.query('SHOW FULL PROCESSLIST')) as Array<{ Info: string | null }>;
    assert.ok(!procs.some((p) => p.Info?.includes('SLEEP(5)')), 'no stray thread');
  } finally {
    await side.query(`DROP DATABASE IF EXISTS \`${schema}\``).catch(() => {});
    await connections.closeAll();
    await side.close();
  }
});
