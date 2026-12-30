/**
 * @fileoverview Relay Preferences module
 * Mirrors cloistr-common/relayprefs for TypeScript/JavaScript services.
 *
 * Provides user relay preference discovery via:
 * 1. Discovery service (fast path)
 * 2. Direct relay query for cloistr-relays (kind:30078)
 * 3. NIP-65 fallback (kind:10002)
 * 4. Default relay as final fallback
 *
 * See: ~/claude/coldforge/cloistr/architecture/relay-preferences.md
 */

import type { Event, Filter } from 'nostr-tools';
import { nextCreatedAt } from './created-at.js';
import { getServiceConfig } from '../config/index.js';
import type { SubscribeOptions } from './types.js';

/**
 * Relay preference entry
 */
export interface RelayPref {
  url: string;
  read: boolean;
  write: boolean;
}

/**
 * Relay preferences result
 */
export interface RelayPrefs {
  /** Relays configured for reading */
  readRelays: string[];
  /** Relays configured for writing */
  writeRelays: string[];
  /** Source of the preferences (discovery, cloistr-relays, nip65, default) */
  source: 'discovery' | 'cloistr-relays' | 'nip65' | 'default';
  /** When these prefs were cached */
  cachedAt: number;
}

/**
 * Discovery service response
 */
interface DiscoveryResponse {
  relays: Array<{
    url: string;
    read: boolean;
    write: boolean;
  }>;
  source?: string;
}

/**
 * Relay preferences configuration
 */
export interface RelayPrefsConfig {
  /** Discovery service URL */
  discoveryUrl?: string;
  /** Default relay URL */
  defaultRelay?: string;
  /** Cache TTL in milliseconds */
  cacheTtl?: number;
  /** Timeout for queries in milliseconds */
  queryTimeout?: number;
}

/**
 * Event kind for cloistr relay preferences
 */
export const RELAY_PREFS_KIND = 30078;

/**
 * D-tag value for cloistr relay preferences
 */
export const RELAY_PREFS_D_TAG = 'cloistr-relays';

/**
 * NIP-65 relay list kind
 */
export const NIP65_KIND = 10002;

/**
 * Default configuration.
 *
 * The service URLs come from the shared reader rather than from literals here,
 * and they are read when they are used rather than when this module is
 * imported.
 *
 * Both of those matter. Literals here would bypass runtime configuration
 * entirely: an app could adopt the container-start mechanism, point itself at
 * another environment, and still reach the production discovery service and the
 * production relay through this path, with nothing in the app's own code to
 * show why. Reading at import time would make correctness depend on module
 * import order, which no app controls.
 *
 * Exported under an underscore for tests only.
 */
export function _defaultRelayPrefsConfig(): Required<RelayPrefsConfig> {
  const services = getServiceConfig();
  return {
    discoveryUrl: services.discoveryUrl,
    defaultRelay: services.relayUrl,
    cacheTtl: 60 * 60 * 1000, // 1 hour
    queryTimeout: 5000,
  };
}

/**
 * In-memory cache for relay preferences
 */
const cache = new Map<string, RelayPrefs>();

/** What a direct read needs from a relay pool. RelayPool fits. */
export interface RelayPrefsPool {
  subscribe: (
    filters: Filter[],
    onEvent: (event: Event) => void,
    options?: Pick<SubscribeOptions, 'oneose' | 'onclose' | 'eoseTimeout'>
  ) => { close: () => void };
}

/** The preferences could not be read. Never the same as "this user has none". */
export class RelayPrefsReadError extends Error {
  constructor(options?: { cause?: unknown }) {
    super('Your relay list could not be read just now', options);
    this.name = 'RelayPrefsReadError';
  }
}

/**
 * Get relay preferences for a pubkey
 *
 * Query chain:
 * 1. Check cache
 * 2. Query discovery service
 * 3. Query relay directly for cloistr-relays
 * 4. Query relay directly for NIP-65
 * 5. Return defaults
 *
 * Defaults mean "this user has no preferences", so they are returned only when
 * a relay said so (or discovery did, and there is no pool to ask). If the read
 * failed this throws RelayPrefsReadError and caches nothing: keep the relays you
 * have, and the next call asks again.
 */
export async function getRelayPrefs(
  pubkey: string,
  config: RelayPrefsConfig = {},
  relayPool?: RelayPrefsPool
): Promise<RelayPrefs> {
  const cfg = { ..._defaultRelayPrefsConfig(), ...config };

  if (!pubkey) {
    return defaultPrefs(cfg);
  }

  // Check cache first
  const cached = getFromCache(pubkey, cfg);
  if (cached) {
    return cached;
  }

  // Try discovery service first (fast path)
  let discoveryError: unknown = null;
  try {
    const prefs = await queryDiscovery(pubkey, cfg);
    if (prefs) {
      setCache(pubkey, prefs);
      return prefs;
    }
  } catch (err) {
    discoveryError = err;
    console.warn('RelayPrefs: Discovery query failed:', err);
  }

  if (!relayPool) {
    if (discoveryError) throw new RelayPrefsReadError({ cause: discoveryError });
    // Not cached: discovery only indexes relays, and one can be asked later.
    return defaultPrefs(cfg);
  }

  const own = await queryForEvent(pubkey, RELAY_PREFS_KIND, RELAY_PREFS_D_TAG, relayPool, cfg);
  if (own.prefs) {
    own.prefs.source = 'cloistr-relays';
    setCache(pubkey, own.prefs);
    return own.prefs;
  }

  // Fallback to NIP-65 (kind:10002)
  const nip65 = await queryForEvent(pubkey, NIP65_KIND, null, relayPool, cfg);
  if (nip65.prefs) {
    nip65.prefs.source = 'nip65';
    // Not cached if the first read failed: cloistr-relays would win, and may exist.
    if (own.answered) setCache(pubkey, nip65.prefs);
    return nip65.prefs;
  }

  if (!own.answered || !nip65.answered) throw new RelayPrefsReadError({ cause: discoveryError ?? undefined });

  // Final fallback: default relay
  const prefs = defaultPrefs(cfg);
  setCache(pubkey, prefs);
  return prefs;
}

/**
 * Query discovery service for relay preferences
 */
async function queryDiscovery(
  pubkey: string,
  config: Required<RelayPrefsConfig>
): Promise<RelayPrefs | null> {
  const url = `${config.discoveryUrl}/api/v1/relay-prefs/${pubkey}`;

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), config.queryTimeout);

  try {
    const response = await fetch(url, {
      method: 'GET',
      headers: { 'Accept': 'application/json' },
      signal: controller.signal,
    });

    clearTimeout(timeoutId);

    if (!response.ok) {
      if (response.status === 404) {
        return null; // No preferences found, not an error
      }
      throw new Error(`Discovery returned ${response.status}`);
    }

    const data: DiscoveryResponse = await response.json();
    return parseDiscoveryResponse(data);
  } finally {
    clearTimeout(timeoutId);
  }
}

/**
 * Parse discovery service response
 */
function parseDiscoveryResponse(data: DiscoveryResponse): RelayPrefs | null {
  if (!data || !data.relays || data.relays.length === 0) {
    return null;
  }

  const readRelays: string[] = [];
  const writeRelays: string[] = [];

  for (const relay of data.relays) {
    if (relay.read) {
      readRelays.push(relay.url);
    }
    if (relay.write) {
      writeRelays.push(relay.url);
    }
  }

  if (readRelays.length === 0 && writeRelays.length === 0) {
    return null;
  }

  return {
    readRelays,
    writeRelays,
    source: 'discovery',
    cachedAt: Date.now(),
  };
}

/** One direct read. `answered`: a relay said that was all; otherwise it failed. */
function queryForEvent(
  pubkey: string,
  kind: number,
  dTag: string | null,
  relayPool: RelayPrefsPool,
  config: Required<RelayPrefsConfig>
): Promise<{ prefs: RelayPrefs | null; answered: boolean }> {
  return new Promise((resolve) => {
    let newest: Event | null = null;
    let sub: { close: () => void } | null = null;
    let done = false;

    const finish = (answered: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(timeout);
      sub?.close();
      resolve({ prefs: newest ? parseRelayTags(newest.tags) : null, answered });
    };
    const timeout = setTimeout(() => finish(false), config.queryTimeout);

    sub = relayPool.subscribe(
      [{ kinds: [kind], authors: [pubkey], ...(dTag === null ? {} : { '#d': [dTag] }), limit: 1 }],
      (e) => {
        // Several relays may hold different versions.
        if (!done && (!newest || e.created_at > newest.created_at)) newest = e;
      },
      {
        oneose: () => finish(true),
        onclose: () => finish(false),
        // Beyond our own limit, or a silent relay would pass for an answer.
        eoseTimeout: config.queryTimeout * 2,
      }
    );
    // Finished before subscribe returned: there was no handle to close yet.
    if (done) sub.close();
  });
}

/**
 * Parse relay tags from event (works for both cloistr-relays and NIP-65)
 */
function parseRelayTags(tags: string[][]): RelayPrefs | null {
  const readRelays: string[] = [];
  const writeRelays: string[] = [];

  for (const tag of tags) {
    if (tag[0] !== 'r') continue;

    const url = tag[1];
    if (!url || !url.startsWith('wss://')) continue;

    const marker = tag[2]; // 'read', 'write', or undefined (both)

    if (!marker || marker === 'read') {
      readRelays.push(url);
    }
    if (!marker || marker === 'write') {
      writeRelays.push(url);
    }
  }

  if (readRelays.length === 0 && writeRelays.length === 0) {
    return null;
  }

  return {
    readRelays,
    writeRelays,
    source: 'cloistr-relays', // Will be overwritten by caller
    cachedAt: Date.now(),
  };
}

/**
 * Default preferences (cloistr relay)
 */
function defaultPrefs(config: Required<RelayPrefsConfig>): RelayPrefs {
  return {
    readRelays: [config.defaultRelay],
    writeRelays: [config.defaultRelay],
    source: 'default',
    cachedAt: Date.now(),
  };
}

/**
 * Get from cache if not expired
 */
function getFromCache(
  pubkey: string,
  config: Required<RelayPrefsConfig>
): RelayPrefs | null {
  const entry = cache.get(pubkey);
  if (!entry) return null;

  // Check TTL
  if (Date.now() - entry.cachedAt > config.cacheTtl) {
    cache.delete(pubkey);
    return null;
  }

  return entry;
}

/**
 * Set cache entry
 */
function setCache(pubkey: string, prefs: RelayPrefs): void {
  cache.set(pubkey, prefs);
}

/**
 * Invalidate cache for a pubkey or all entries
 */
export function invalidateCache(pubkey?: string): void {
  if (pubkey) {
    cache.delete(pubkey);
  } else {
    cache.clear();
  }
}

/**
 * Create a cloistr-relays event for signing
 */
export function createRelayPrefsEvent(relays: RelayPref[], pubkey?: string): Omit<Event, 'id' | 'sig' | 'pubkey'> {
  const tags: string[][] = [['d', RELAY_PREFS_D_TAG]];

  for (const relay of relays) {
    if (relay.read && relay.write) {
      tags.push(['r', relay.url]);
    } else if (relay.read) {
      tags.push(['r', relay.url, 'read']);
    } else if (relay.write) {
      tags.push(['r', relay.url, 'write']);
    }
  }

  return {
    kind: RELAY_PREFS_KIND,
    created_at: pubkey
      ? nextCreatedAt(`${RELAY_PREFS_KIND}:${pubkey}:${RELAY_PREFS_D_TAG}`)
      : Math.floor(Date.now() / 1000),
    tags,
    content: '',
  };
}

/**
 * React hook for relay preferences
 * Returns relay prefs for the current user
 */
export function useRelayPrefs(
  _pubkey: string | undefined,
  _config?: RelayPrefsConfig
): {
  prefs: RelayPrefs | null;
  loading: boolean;
  error: Error | null;
  refetch: () => void;
} {
  // This will be implemented by importing React hooks
  // For now, provide a basic implementation
  throw new Error('useRelayPrefs requires React. Import from @cloistr/collab-common/react');
}
