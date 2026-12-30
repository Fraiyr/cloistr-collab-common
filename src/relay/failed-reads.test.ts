/**
 * A relay that cannot read answers CLOSED, not EOSE. That is a failed read: it
 * must never look like "there is nothing", nor be remembered as such.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Event } from 'nostr-tools';
import { RelayPool } from './pool.js';
import { _resetServiceConfig, RUNTIME_CONFIG_GLOBAL } from '../config/index.js';
import { getRelayPrefs, invalidateCache, RelayPrefsReadError, RELAY_PREFS_KIND, NIP65_KIND } from './relay-prefs.js';

type Handlers = { onevent(e: Event): void; oneose(): void; onclose(reason?: string): void; eoseTimeout?: number };
type Answer = 'EOSE' | 'CLOSED' | 'silence' | Event;
type Relays = Record<string, (kind: number) => Answer>;

const PK = 'ab'.repeat(32);
const list = (kind: number, url: string, created_at = 1): Event =>
  ({ id: url + created_at, kind, pubkey: PK, created_at, tags: [['r', url]], content: '', sig: '' }) as Event;

const pools: RelayPool[] = [];
/** The real pool, on relays that answer each read as told. */
function poolOf(relays: Relays, sync = false) {
  const pool = new RelayPool({ relayUrls: [], autoConnect: false } as never);
  pools.push(pool);
  const asked: Array<{ eoseTimeout?: number }> = [];
  for (const [url, answer] of Object.entries(relays)) {
    const relay = {
      url,
      close() {},
      subscribe(filters: Array<{ kinds: number[] }>, h: Handlers) {
        asked.push({ eoseTimeout: h.eoseTimeout });
        const a = answer(filters[0].kinds[0]);
        const go = () => {
          if (a === 'CLOSED') h.onclose('error: database unavailable');
          else if (a === 'EOSE') h.oneose();
          else if (a !== 'silence') {
            h.onevent(a);
            h.oneose();
          }
        };
        if (sync) go();
        else queueMicrotask(go);
        return { close() {} };
      },
    };
    (pool as unknown as { relays: Map<string, unknown> }).relays.set(url, { url, relay, status: 'connected' });
  }
  return Object.assign(pool, { asked });
}

const config = { discoveryUrl: 'https://discover.test', defaultRelay: 'wss://default.test', queryTimeout: 40 };
let discovery: () => Promise<Response>;

beforeEach(() => {
  invalidateCache();
  _resetServiceConfig();
  vi.stubGlobal('window', {
    [RUNTIME_CONFIG_GLOBAL]: {
      relayUrl: 'wss://default.test',
      blossomUrl: 'https://files.test',
      discoveryUrl: 'https://discover.test',
      signerUrl: 'https://signer.test',
      environment: 'test',
    },
  });
  discovery = async () => new Response('', { status: 404 });
  vi.stubGlobal('fetch', () => discovery());
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  for (const pool of pools.splice(0)) pool.destroy();
  vi.unstubAllGlobals();
  _resetServiceConfig();
  vi.restoreAllMocks();
});

describe('RelayPool.subscribe', () => {
  const read = async (relays: Relays, sync = false) => {
    const seen: string[] = [];
    poolOf(relays, sync).subscribe([{ kinds: [1] }], () => seen.push('event'), {
      oneose: () => seen.push('eose'),
      onclose: () => seen.push('close'),
    });
    await new Promise((r) => setTimeout(r, 5));
    return seen;
  };

  it.each([
    ['one relay, CLOSED', { a: () => 'CLOSED' }, ['close']],
    ['all CLOSED', { a: () => 'CLOSED', b: () => 'CLOSED' }, ['close']],
    ['one CLOSED, one answered: finished, not left hanging', { a: () => 'CLOSED', b: () => 'EOSE' }, ['eose']],
    ['the other way round', { a: () => 'EOSE', b: () => 'CLOSED' }, ['eose']],
    ['all answered', { a: () => 'EOSE', b: () => 'EOSE' }, ['eose']],
    ['one still silent: not finished', { a: () => 'EOSE', b: () => 'silence' }, []],
  ] as Array<[string, Relays, string[]]>)('%s', async (_name, relays, want) => {
    expect(await read(relays)).toEqual(want);
    expect(await read(relays, true), 'answered before all relays were asked').toEqual(want);
  });
});

describe('getRelayPrefs', () => {
  const failing = { a: () => 'CLOSED' as const };

  it.each([
    ['CLOSED', failing],
    ['silence', { a: () => 'silence' as const }],
    ['all of several CLOSED', { a: () => 'CLOSED' as const, b: () => 'CLOSED' as const }],
  ])('%s: throws, and is not remembered', async (_name, relays) => {
    await expect(getRelayPrefs(PK, config, poolOf(relays))).rejects.toBeInstanceOf(RelayPrefsReadError);
    const recovered = poolOf({ a: (kind) => (kind === RELAY_PREFS_KIND ? list(kind, 'wss://mine.test') : 'EOSE') });
    expect((await getRelayPrefs(PK, config, recovered)).writeRelays).toEqual(['wss://mine.test']);
  });

  it('a relay that says there is none: the default, and remembered', async () => {
    const pool = poolOf({ a: () => 'EOSE', b: () => 'CLOSED' });
    expect((await getRelayPrefs(PK, config, pool)).source).toBe('default');
    expect((await getRelayPrefs(PK, config, poolOf(failing))).source).toBe('default');
  });

  it('a NIP-65 list found after the first read failed: used, not remembered', async () => {
    const pool = poolOf({ a: (kind) => (kind === NIP65_KIND ? list(kind, 'wss://nip65.test') : 'CLOSED') });
    expect((await getRelayPrefs(PK, config, pool)).writeRelays).toEqual(['wss://nip65.test']);
    const recovered = poolOf({ a: (kind) => (kind === RELAY_PREFS_KIND ? list(kind, 'wss://mine.test') : 'EOSE') });
    expect((await getRelayPrefs(PK, config, recovered)).source).toBe('cloistr-relays');
  });

  it('two versions: the newer one, whichever relay is quicker', async () => {
    const pool = poolOf({
      a: (kind) => list(kind, 'wss://new.test', 2),
      b: (kind) => list(kind, 'wss://old.test', 1),
    });
    expect((await getRelayPrefs(PK, config, pool)).writeRelays).toEqual(['wss://new.test']);
  });

  it("asks nostr-tools not to report an end by itself within the time limit", async () => {
    const pool = poolOf({ a: () => 'EOSE' });
    await getRelayPrefs(PK, config, pool);
    expect(pool.asked.every((o) => o.eoseTimeout! > config.queryTimeout)).toBe(true);
  });

  it('no pool to ask: discovery may say there is none, but not fail', async () => {
    expect((await getRelayPrefs(PK, config)).source).toBe('default');
    expect((await getRelayPrefs(PK, config, poolOf({ a: (kind) => list(kind, 'wss://mine.test') }))).source).toBe('cloistr-relays');
    invalidateCache();
    discovery = async () => new Response('', { status: 503 });
    await expect(getRelayPrefs(PK, config)).rejects.toBeInstanceOf(RelayPrefsReadError);
  });
});
