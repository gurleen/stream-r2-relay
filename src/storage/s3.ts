import { AwsClient } from "aws4fetch";
import type { ObjectStore, PutOptions, StoredObject } from "./object-store";

export interface S3Config {
  /** e.g. https://<account>.r2.cloudflarestorage.com or https://s3.us-west-004.backblazeb2.com */
  endpoint: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** "auto" for R2. */
  region?: string;
  /** Injected for tests. */
  fetch?: typeof fetch;
}

/** S3-API implementation (SigV4 via aws4fetch), path-style addressing. */
export class S3ObjectStore implements ObjectStore {
  private readonly client: AwsClient;
  private readonly base: string;
  private readonly fetcher: typeof fetch;

  constructor(cfg: S3Config) {
    this.client = new AwsClient({
      accessKeyId: cfg.accessKeyId,
      secretAccessKey: cfg.secretAccessKey,
      service: "s3",
      region: cfg.region ?? "auto",
    });
    this.base = `${cfg.endpoint.replace(/\/+$/, "")}/${encodeURIComponent(cfg.bucket)}`;
    this.fetcher = cfg.fetch ?? ((...args) => fetch(...args));
  }

  private url(key: string): string {
    return `${this.base}/${key.split("/").map(encodeURIComponent).join("/")}`;
  }

  private async send(method: string, key: string, init: RequestInit = {}): Promise<Response> {
    const signed = await this.client.sign(this.url(key), { ...init, method });
    return this.fetcher(signed);
  }

  async put(key: string, body: ArrayBuffer | Uint8Array<ArrayBuffer> | string, opts: PutOptions): Promise<void> {
    const res = await this.send("PUT", key, {
      body,
      headers: { "content-type": opts.contentType, "cache-control": opts.cacheControl },
    });
    if (!res.ok) throw new Error(`S3 PUT ${key} failed: ${res.status}`);
    await res.body?.cancel();
  }

  async get(key: string): Promise<StoredObject | null> {
    const res = await this.send("GET", key);
    if (res.status === 404) {
      await res.body?.cancel();
      return null;
    }
    if (!res.ok || !res.body) throw new Error(`S3 GET ${key} failed: ${res.status}`);
    const out: StoredObject = { body: res.body };
    const ct = res.headers.get("content-type");
    const cc = res.headers.get("cache-control");
    const etag = res.headers.get("etag");
    const len = res.headers.get("content-length");
    if (ct) out.contentType = ct;
    if (cc) out.cacheControl = cc;
    if (etag) out.etag = etag;
    if (len) out.size = Number(len);
    return out;
  }

  async delete(key: string): Promise<void> {
    const res = await this.send("DELETE", key);
    if (!res.ok && res.status !== 404) throw new Error(`S3 DELETE ${key} failed: ${res.status}`);
    await res.body?.cancel();
  }
}
