/**
 * One RelayDO per Stream live input ID (idFromName(inputId)). Started by the
 * webhook on live_input.connected, stopped on live_input.disconnected, driven
 * by Durable Object alarms in between.
 */
import { DurableObject } from "cloudflare:workers";
import { StreamManifestUrlProvider, streamOrigin } from "../cloudflare/stream";
import { generateSegmentKey, importSegmentKey } from "../crypto/aes";
import { unwrapKey, wrapKey } from "../crypto/key-wrap";
import { type Env, intVar } from "../env";
import { storeFromEnv } from "../storage";
import { RelayEngine, type RelayStatusReport } from "./engine";
import { initialRelayState, type RelayState } from "./state";

const STATE_KEY = "state";
const WRAPPED_KEY = "wrappedKey";
const ERROR_BACKOFF_MS = 5000;

export function keyUriFor(streamId: string): string {
  return `/keys/${streamId}`;
}

export class RelayDO extends DurableObject<Env> {
  private state: RelayState | null = null;
  private segmentKey: CryptoKey | null = null;
  private urlProvider: StreamManifestUrlProvider | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.state = (await ctx.storage.get<RelayState>(STATE_KEY)) ?? null;
    });
  }

  /** Called on live_input.connected (or the dev start endpoint). */
  async start(streamId: string): Promise<RelayStatusReport> {
    if (!this.state) this.state = initialRelayState(streamId);
    await this.ensureKey();
    const engine = await this.engine();
    engine.start();
    await this.save();
    await this.ctx.storage.setAlarm(Date.now());
    return engine.status();
  }

  /** Called on live_input.disconnected. */
  async stop(): Promise<RelayStatusReport | null> {
    if (!this.state) return null;
    const engine = await this.engine();
    engine.requestStop();
    await this.save();
    if ((await this.ctx.storage.getAlarm()) === null && this.state.status === "stopping") {
      await this.ctx.storage.setAlarm(Date.now());
    }
    return engine.status();
  }

  async status(): Promise<RelayStatusReport | null> {
    if (!this.state) return null;
    return (await this.engine()).status();
  }

  /** Wrapped (KEY_ENCRYPTION_SECRET) AES-128 key; the edge Worker unwraps it. */
  async getWrappedKey(): Promise<string | null> {
    return (await this.ctx.storage.get<string>(WRAPPED_KEY)) ?? null;
  }

  override async alarm(): Promise<void> {
    if (!this.state) return;
    const engine = await this.engine();
    let next: number | null;
    try {
      next = (await engine.tick()).nextDelayMs;
    } catch (e) {
      this.state.lastError = e instanceof Error ? e.message : String(e);
      console.error(`[relay ${this.state.streamId}] tick failed: ${this.state.lastError}`);
      next = ERROR_BACKOFF_MS;
    }
    await this.save();
    if (next !== null) await this.ctx.storage.setAlarm(Date.now() + next);
  }

  private async save(): Promise<void> {
    if (this.state) await this.ctx.storage.put(STATE_KEY, this.state);
  }

  private async ensureKey(): Promise<void> {
    if (await this.ctx.storage.get<string>(WRAPPED_KEY)) return;
    const raw = generateSegmentKey();
    await this.ctx.storage.put(WRAPPED_KEY, await wrapKey(this.env.KEY_ENCRYPTION_SECRET, this.state!.streamId, raw));
  }

  private async loadSegmentKey(): Promise<CryptoKey> {
    if (this.segmentKey) return this.segmentKey;
    const wrapped = await this.ctx.storage.get<string>(WRAPPED_KEY);
    if (!wrapped) throw new Error("no content key; relay never started");
    this.segmentKey = await importSegmentKey(
      await unwrapKey(this.env.KEY_ENCRYPTION_SECRET, this.state!.streamId, wrapped),
    );
    return this.segmentKey;
  }

  private async engine(): Promise<RelayEngine> {
    const state = this.state!;
    const env = this.env;
    if (!this.urlProvider) {
      this.urlProvider = new StreamManifestUrlProvider(
        streamOrigin(env.STREAM_CUSTOMER_CODE, env.STREAM_ORIGIN_BASE),
        state.streamId,
        env.STREAM_SIGNING_KEY || undefined,
      );
    }
    const provider = this.urlProvider;
    const segmentKey = (await this.ctx.storage.get<string>(WRAPPED_KEY)) ? await this.loadSegmentKey() : null;
    const cfg: ConstructorParameters<typeof RelayEngine>[1] = {
      windowSegments: Math.max(1, intVar(env.WINDOW_SEGMENTS, 8)),
      keyUri: keyUriFor(state.streamId),
      masterRefreshMs: 60_000,
      disconnectGraceMs: intVar(env.DISCONNECT_GRACE_MS, 30_000),
    };
    const poll = intVar(env.POLL_INTERVAL_MS, 0);
    if (poll > 0) cfg.pollIntervalMs = poll;
    return new RelayEngine(state, cfg, {
      fetch: (url, init) => fetch(url, init),
      store: storeFromEnv(env),
      now: () => Date.now(),
      manifestUrl: () => provider.url(Date.now()),
      // Only status() runs without a key, and it never encrypts.
      segmentKey: segmentKey as CryptoKey,
      log: (msg) => console.log(msg),
    });
  }
}
