import type { RelayDO } from "./relay/relay-do";
import type { SessionsDO } from "./sessions/sessions-do";

export interface Env {
  BUCKET: R2Bucket;
  RELAY: DurableObjectNamespace<RelayDO>;
  SESSIONS: DurableObjectNamespace<SessionsDO>;

  /** Stream customer subdomain code: https://customer-<CODE>.cloudflarestream.com */
  STREAM_CUSTOMER_CODE: string;
  /** Overrides the Stream origin (e.g. a local mock). Defaults to the customer domain. */
  STREAM_ORIGIN_BASE?: string;
  /** Optional Stream signing key, JSON from `POST /stream/keys` ({"id","jwk"}). */
  STREAM_SIGNING_KEY?: string;
  STREAM_WEBHOOK_SECRET: string;
  VIEWER_TOKEN_SECRET: string;
  KEY_ENCRYPTION_SECRET: string;

  WINDOW_SEGMENTS?: string;
  MAX_SESSIONS?: string;
  VIEWER_TOKEN_TTL_S?: string;
  SESSION_CHECK_TTL_MS?: string;
  POLL_INTERVAL_MS?: string;
  DISCONNECT_GRACE_MS?: string;
  ALLOWED_ORIGINS?: string;
  DEV_MODE?: string;
  ADMIN_TOKEN?: string;

  S3_ENDPOINT?: string;
  S3_BUCKET?: string;
  S3_REGION?: string;
  S3_ACCESS_KEY_ID?: string;
  S3_SECRET_ACCESS_KEY?: string;
}

export function intVar(value: string | undefined, fallback: number): number {
  if (value === undefined || value === "") return fallback;
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) ? n : fallback;
}

export function isDevMode(env: Env): boolean {
  return env.DEV_MODE === "true" || env.DEV_MODE === "1";
}
