/**
 * One shared password for the whole app, asked for by the browser's own prompt (HTTP Basic).
 * The username is ignored. The password comes only from the APP_PASSWORD environment variable.
 *
 * Never log the Authorization header, the password or an attempted password.
 */
import crypto from 'crypto';
import type { Request, RequestHandler } from 'express';
import { isProductionEnv, PathEnv } from '../models/databasePath';

export const MIN_PASSWORD_LENGTH = 12;
export const REALM = 'Estimates and invoices';

/**
 * The shared password, or null when none is set outside production (local development only).
 * Throws in production when it is missing or empty, and anywhere when it is too short.
 * Error messages never include the value.
 */
export function resolveAppPassword(env: PathEnv): string | null {
  const value = env.APP_PASSWORD;
  if (value === undefined || value === '') {
    if (isProductionEnv(env)) {
      throw new Error('Refusing to start: APP_PASSWORD is not set. Set it in the Railway service variables.');
    }
    return null;
  }
  if (value.length < MIN_PASSWORD_LENGTH) {
    throw new Error(`Refusing to start: APP_PASSWORD is shorter than ${MIN_PASSWORD_LENGTH} characters.`);
  }
  return value;
}

/** The password from an `Authorization: Basic ...` header, or null if there is none or it is malformed. */
export function parseBasicPassword(header: string | undefined): string | null {
  if (!header) return null;
  const match = /^Basic\s+([A-Za-z0-9+/=]+)\s*$/i.exec(header);
  if (!match) return null;
  const decoded = Buffer.from(match[1], 'base64').toString('utf8');
  const colon = decoded.indexOf(':');
  if (colon === -1) return null;
  return decoded.slice(colon + 1);
}

/** Constant-time comparison (digests have equal length whatever the inputs). */
export function passwordsMatch(supplied: string, expected: string): boolean {
  const a = crypto.createHash('sha256').update(supplied, 'utf8').digest();
  const b = crypto.createHash('sha256').update(expected, 'utf8').digest();
  return crypto.timingSafeEqual(a, b);
}

export interface LimiterOptions {
  /** Distinct wrong passwords from one address, within windowMs, that trigger a block. */
  maxDistinctFailures?: number;
  windowMs?: number;
  blockMs?: number;
  /** Cap on addresses tracked in memory. */
  maxTrackedAddresses?: number;
  now?: () => number;
}

interface Entry {
  windowStart: number;
  fingerprints: Set<string>;
  blockedUntil: number;
}

/**
 * Counts DISTINCT wrong passwords per address. The same wrong password repeated (a stale browser
 * tab still sending the old password after it changes) counts once, so it cannot lock out an
 * address; someone guessing has to try different passwords, and each one counts.
 *
 * Attempts are kept only as keyed hashes (HMAC with a random per-process key), in memory, and are
 * never logged. A restart clears everything.
 */
export class FailureLimiter {
  readonly maxDistinctFailures: number;
  readonly windowMs: number;
  readonly blockMs: number;
  private readonly maxTracked: number;
  private readonly now: () => number;
  private readonly key = crypto.randomBytes(32);
  private readonly entries = new Map<string, Entry>();

  constructor(options: LimiterOptions = {}) {
    this.maxDistinctFailures = options.maxDistinctFailures ?? 10;
    this.windowMs = options.windowMs ?? 15 * 60 * 1000;
    this.blockMs = options.blockMs ?? 15 * 60 * 1000;
    this.maxTracked = options.maxTrackedAddresses ?? 10000;
    this.now = options.now ?? Date.now;
  }

  /** Milliseconds left on a block for this address, or 0. */
  blockedFor(address: string): number {
    const entry = this.entries.get(address);
    if (!entry) return 0;
    const left = entry.blockedUntil - this.now();
    return left > 0 ? left : 0;
  }

  /** Records a wrong password; returns how many distinct ones are counted and whether it is now blocked. */
  recordFailure(address: string, attempted: string): { distinct: number; blocked: boolean } {
    const now = this.now();
    let entry = this.entries.get(address);
    if (!entry || (now - entry.windowStart >= this.windowMs && entry.blockedUntil <= now)) {
      entry = { windowStart: now, fingerprints: new Set(), blockedUntil: 0 };
      this.entries.delete(address);
      this.entries.set(address, entry);
      this.prune(now);
    }
    entry.fingerprints.add(crypto.createHmac('sha256', this.key).update(attempted, 'utf8').digest('hex'));
    if (entry.fingerprints.size >= this.maxDistinctFailures && entry.blockedUntil <= now) {
      entry.blockedUntil = now + this.blockMs;
    }
    return { distinct: entry.fingerprints.size, blocked: entry.blockedUntil > now };
  }

  get trackedAddresses(): number {
    return this.entries.size;
  }

  private prune(now: number): void {
    if (this.entries.size <= this.maxTracked) return;
    for (const [address, entry] of this.entries) {
      if (now - entry.windowStart >= this.windowMs && entry.blockedUntil <= now) this.entries.delete(address);
    }
    // Still too many: drop the oldest (Map keeps insertion order)
    for (const address of this.entries.keys()) {
      if (this.entries.size <= this.maxTracked) break;
      this.entries.delete(address);
    }
  }
}

export interface SharedPasswordOptions {
  password: string;
  limiter?: FailureLimiter;
  /** Requests that skip the password (the health check). */
  isOpen?: (req: Request) => boolean;
  log?: (message: string) => void;
}

export const isHealthCheck = (req: Request) =>
  (req.method === 'GET' || req.method === 'HEAD') && req.path === '/api/health';

export function sharedPasswordAuth(options: SharedPasswordOptions): RequestHandler {
  const limiter = options.limiter ?? new FailureLimiter();
  const isOpen = options.isOpen ?? isHealthCheck;
  const log = options.log ?? ((message: string) => console.log(message));

  const challenge = (res: Parameters<RequestHandler>[1]) => {
    res.set('WWW-Authenticate', `Basic realm="${REALM}", charset="UTF-8"`);
    res.status(401).type('text/plain').send('Password required.');
  };

  return (req, res, next) => {
    if (isOpen(req)) return next();

    const address = req.ip || req.socket.remoteAddress || 'unknown';
    const blockedMs = limiter.blockedFor(address);
    if (blockedMs > 0) {
      res.set('Retry-After', String(Math.ceil(blockedMs / 1000)));
      res.status(429).type('text/plain').send('Too many wrong passwords from this address. Try again later.');
      return;
    }

    const supplied = parseBasicPassword(req.headers.authorization);
    if (supplied === null) return challenge(res); // no password yet: prompt, not counted

    if (passwordsMatch(supplied, options.password)) return next();

    const { distinct, blocked } = limiter.recordFailure(address, supplied);
    log(`🔒 Wrong password from ${address} (${distinct}/${limiter.maxDistinctFailures} distinct in window)${blocked ? `, blocked for ${Math.round(limiter.blockMs / 60000)} min` : ''}`);
    return challenge(res);
  };
}
