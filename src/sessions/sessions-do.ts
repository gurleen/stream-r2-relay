/**
 * One SessionsDO per account/viewer ID. Tracks active session IDs (`sid`)
 * and enforces a concurrent-session limit: a new session evicts the oldest,
 * and an evicted sid is rejected from then on.
 *
 * Sessions are registered when a token is minted (`register`) and, for tokens
 * minted elsewhere, on first sight by the edge Worker (`check` with
 * registerIfNew). An evicted sid can never re-register.
 */
import { DurableObject } from "cloudflare:workers";
import type { Env } from "../env";

interface SessionRecord {
  sid: string;
  createdAt: number;
  lastSeen: number;
}

interface SessionsState {
  active: SessionRecord[];
  /** sid -> eviction time. */
  evicted: Record<string, number>;
}

export interface SessionCheck {
  ok: boolean;
  /** sids evicted by this call. */
  evicted: string[];
}

const EVICTED_RETENTION_MS = 24 * 60 * 60 * 1000;
const MAX_EVICTED = 500;
const LAST_SEEN_WRITE_INTERVAL_MS = 60_000;

export class SessionsDO extends DurableObject<Env> {
  private state: SessionsState = { active: [], evicted: {} };

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.state = (await ctx.storage.get<SessionsState>("sessions")) ?? { active: [], evicted: {} };
    });
  }

  /** Registers `sid` (new login). Evicts the oldest sessions beyond `maxSessions`. */
  async register(sid: string, maxSessions: number): Promise<SessionCheck> {
    return this.check(sid, maxSessions, true);
  }

  /**
   * Is `sid` an active session? Unknown sids are registered when
   * `registerIfNew` is set (token minted by another service).
   */
  async check(sid: string, maxSessions: number, registerIfNew = true): Promise<SessionCheck> {
    const now = Date.now();
    const s = this.state;
    if (s.evicted[sid] !== undefined) return { ok: false, evicted: [] };
    const existing = s.active.find((r) => r.sid === sid);
    if (existing) {
      if (now - existing.lastSeen > LAST_SEEN_WRITE_INTERVAL_MS) {
        existing.lastSeen = now;
        await this.save();
      }
      return { ok: true, evicted: [] };
    }
    if (!registerIfNew) return { ok: false, evicted: [] };
    s.active.push({ sid, createdAt: now, lastSeen: now });
    s.active.sort((a, b) => a.createdAt - b.createdAt);
    const evicted: string[] = [];
    const max = Math.max(1, maxSessions);
    while (s.active.length > max) {
      const oldest = s.active.shift()!;
      s.evicted[oldest.sid] = now;
      evicted.push(oldest.sid);
    }
    this.prune(now);
    await this.save();
    return { ok: true, evicted };
  }

  async revoke(sid: string): Promise<void> {
    this.state.active = this.state.active.filter((r) => r.sid !== sid);
    this.state.evicted[sid] = Date.now();
    await this.save();
  }

  async list(): Promise<SessionsState> {
    return this.state;
  }

  private prune(now: number): void {
    const entries = Object.entries(this.state.evicted)
      .filter(([, t]) => now - t < EVICTED_RETENTION_MS)
      .sort((a, b) => b[1] - a[1])
      .slice(0, MAX_EVICTED);
    this.state.evicted = Object.fromEntries(entries);
  }

  private async save(): Promise<void> {
    await this.ctx.storage.put("sessions", this.state);
  }
}
