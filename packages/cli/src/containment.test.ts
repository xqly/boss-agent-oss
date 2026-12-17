import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import type { Logger } from '@boss/protocol';
import { CONTAINMENT_DROP_IN, ensureContainment, type EnsureContainmentOptions } from './containment.js';

/**
 * One intern's process killed for memory must not stop the Desk, and every intern with it.
 * Units installed before OOMPolicy=continue get it from the Leader service, once, without a
 * restart; a value the Operator set and a Node with no Desk are left as they are.
 */

const MAIN_PID = 4242;
const STOCK = { LoadState: 'loaded', OOMPolicy: 'stop', MemoryMax: 'infinity', DropInPaths: '' };
const DROP_IN = '[Service]\nOOMPolicy=continue\nMemoryMax=90%\n';

/** `units` is what `systemctl show` says of each unit; a unit not named is not found. */
function rig(units: Record<string, Record<string, string>>, overrides: Partial<EnsureContainmentOptions> = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'containment-'));
  const commands: string[] = [];
  const silent = () => {};
  const logger: Logger = { debug: silent, info: silent, warn: silent, error: silent, child: () => logger };
  const options: EnsureContainmentOptions = {
    logger, platform: 'linux', pid: MAIN_PID, env: { INVOCATION_ID: 'invocation' }, unitDirectory: directory,
    run: async (command, args) => {
      commands.push([command, ...args].join(' '));
      if (args.includes('daemon-reload')) return '';
      const found = units[args.at(-1)!] ?? { LoadState: 'not-found' };
      return Object.entries(found).map(([key, value]) => `${key}=${value}`).join('\n') + '\n';
    },
    ...overrides,
  };
  const dropIn = (unit: string) => join(directory, `${unit}.service.d`, CONTAINMENT_DROP_IN);
  const reloads = () => commands.filter((line) => line.endsWith('daemon-reload')).length;
  return { options, dropIn, reloads };
}

it('gives units installed before it OOMPolicy=continue and a memory cap, from the Leader service only, once', async () => {
  const units = { 'boss-leader': { ...STOCK, MainPID: String(MAIN_PID) }, 'boss-desk': { ...STOCK } };
  const elsewhere = rig(units, { pid: 7 });
  assert.equal(await ensureContainment(elsewhere.options), 'skipped', 'a gateway run in a terminal writes nothing');
  assert.equal(existsSync(elsewhere.dropIn('boss-desk')), false);

  const r = rig(units);
  assert.equal(await ensureContainment(r.options), 'applied');
  assert.equal(readFileSync(r.dropIn('boss-desk'), 'utf8'), DROP_IN);
  assert.equal(readFileSync(r.dropIn('boss-leader'), 'utf8'), DROP_IN);
  assert.equal(existsSync(r.dropIn('boss-terminal')), false, 'a unit that is not installed is not created');
  assert.equal(r.reloads(), 1);

  // The reload loaded it: the next start finds nothing to do.
  for (const unit of ['boss-leader', 'boss-desk'] as const) Object.assign(units[unit], { OOMPolicy: 'continue', MemoryMax: '22623469568', DropInPaths: r.dropIn(unit) });
  assert.equal(await ensureContainment(r.options), 'contained');
  assert.equal(r.reloads(), 1);
});

it('keeps a value the Operator set, and leaves a Node without a Desk alone', async () => {
  const leader = { ...STOCK, MainPID: String(MAIN_PID) };
  const legacy = rig({ 'boss-leader': leader });
  assert.equal(await ensureContainment(legacy.options), 'skipped', 'its update refuses to adopt the Runtime once the Leader has a drop-in');
  assert.equal(existsSync(legacy.dropIn('boss-leader')), false);

  const units: Record<string, Record<string, string>> = {
    'boss-leader': { ...leader, OOMPolicy: 'continue', MemoryMax: '8589934592' },
    'boss-desk': { ...STOCK },
  };
  const r = rig(units);
  // This drop-in is loaded, but the Operator's override.conf sorts after it and puts the defaults back.
  mkdirSync(join(r.dropIn('boss-desk'), '..'), { recursive: true });
  writeFileSync(r.dropIn('boss-desk'), DROP_IN);
  units['boss-desk']!.DropInPaths = `${r.dropIn('boss-desk')} ${join(r.dropIn('boss-desk'), '..', 'override.conf')}`;
  assert.equal(await ensureContainment(r.options), 'contained');
  assert.equal(r.reloads(), 0);
  assert.equal(existsSync(r.dropIn('boss-leader')), false, "the Operator's own cap is kept");
});
