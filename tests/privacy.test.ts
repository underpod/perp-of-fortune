import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { EpisodeTracker } from '../src/episode-tracker.js';
import type { Episode } from '../src/episode.js';
import { startServer } from '../src/server.js';
import { Store } from '../src/store.js';
import { Tracker } from '../src/tracker.js';

const marker = 'private-fixture-marker';

test('dashboard serves the public plan, not operator data or raw errors', async t => {
  const now = Date.now();
  const startsAt = now - 1_000, endsAt = startsAt + 3_600_000;
  const episode: Episode = {
    version: 1, id: 'public-id', createdAt: now, theme: 'Test pair', startsAt, endsAt,
    perpNetwork: 'testnet', perp: { side: 'short', coin: 'SOL', leverage: 2, marginUsd: 50, thesis: 'Test' },
    binary: { budgetUsd: 10, side: 'up', limitPrice: 0.55, reconciliationError: marker,
      prepared: { state: 'uncertain', clientOrderId: marker, shares: 10, limitPrice: 0.55, preparedAt: now, expiresAt: endsAt },
      market: { venue: 'kalshi-demo', slug: 'btc', eventSlug: 'hour', title: 'BTC', startsAt, endsAt, rules: 'Test',
        settlementAt: null, status: 'OPEN', priceTick: 0.01, minimumShares: 1, feeCoefficient: null, priceToBeat: 90000 } },
  };
  Object.assign(episode.perp, { extra: marker });
  const feed = new EpisodeTracker({ getQuote: async () => { throw new Error(marker); }, getSettlement: async () => null },
    () => episode, null, async () => null);
  await feed.tick();
  const store = new Store(':memory:');
  const server = startServer(new Tracker(store), store, 0, feed);
  t.after(() => { server.close(); });
  await once(server, 'listening');
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const origin = `http://127.0.0.1:${addr.port}`;
  const res = await fetch(`${origin}/api/episode`, { headers: { Origin: 'https://other.invalid' } });
  assert.equal(res.headers.get('access-control-allow-origin'), null);
  const body = await res.text();
  assert.ok(!body.includes(marker));
  const view = JSON.parse(body);
  assert.equal(view.episode.binary.market.venue, 'kalshi-demo');
  assert.equal(view.episode.perpNetwork, 'testnet');
  assert.equal(view.binary.status, 'uncertain');
  const state = await (await fetch(`${origin}/api/state`)).json();
  assert.equal(typeof state.walletConfigured, 'boolean');
  assert.ok(!('wallet' in state));
});

test('invalid wallet never escapes and local .env cannot inject operator settings', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'perp-env-'));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  writeFileSync(join(cwd, '.env'), `UNDERPOD_WALLET=${marker}\nKALSHI_API_KEY_ID=${marker}\nXDG_CONFIG_HOME=${marker}\nHL_NET=testnet\nUNDERPOD_EPISODE=custom.json\n`);
  const script = `import {WALLET} from '${pathToFileURL(resolve('src/config.ts'))}';
    import '${pathToFileURL(resolve('scripts/hllib.ts'))}';
    console.log(JSON.stringify([WALLET,process.env.KALSHI_API_KEY_ID,process.env.XDG_CONFIG_HOME,process.env.UNDERPOD_EPISODE]));`;
  const result = spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), '--input-type=module', '-e', script],
    { cwd, env: { PATH: process.env.PATH }, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(!result.stderr.includes(marker));
  assert.deepEqual(JSON.parse(result.stdout), ['', null, null, 'custom.json']);
});

test('both send commands consume stdin without echoing a signature or exchange errors', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'perp-stdin-'));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  const hook = join(cwd, 'offline.mjs');
  writeFileSync(hook, `globalThis.fetch = async (_, req) => {
    const {signature} = JSON.parse(req.body);
    if (signature.r !== '0x'+'ab'.repeat(32) || signature.s !== '0x'+'cd'.repeat(32) || signature.v !== 27) throw new Error('Incorrect payload');
    return Response.json({status:'err',response:'${marker}',signature});
  };`);
  const input = '0x' + 'ab'.repeat(32) + 'cd'.repeat(32) + '00\n';
  for (const script of ['hl', 'xfer']) {
    writeFileSync(join(cwd, `underpod-${script}-pending.json`), JSON.stringify({ network: 'testnet', nonce: 1, action: {}, label: 'fixture' }));
    const run = spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), '--import', hook, resolve(`scripts/${script}.ts`), 'send'],
      { cwd, input, env: { PATH: process.env.PATH, TMPDIR: cwd, HL_NET: 'testnet' }, encoding: 'utf8' });
    assert.equal(run.status, 1);
    assert.match(run.stderr, /reconcile before retrying/);
    assert.doesNotMatch(run.stdout + run.stderr, /private-fixture-marker|(?:ab|cd){32}/);
  }
});
