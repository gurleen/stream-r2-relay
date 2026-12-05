import type { ObjectStore, PutOptions, StoredObject } from "./object-store";

export class R2ObjectStore implements ObjectStore {
  constructor(private readonly bucket: R2Bucket) {}

  async put(key: string, body: ArrayBuffer | Uint8Array<ArrayBuffer> | string, opts: PutOptions): Promise<void> {
    await this.bucket.put(key, body, {
      httpMetadata: { contentType: opts.contentType, cacheControl: opts.cacheControl },
    });
  }

  async get(key: string): Promise<StoredObject | null> {
    const obj = await this.bucket.get(key);
    if (!obj) return null;
    const out: StoredObject = { body: obj.body, etag: obj.httpEtag, size: obj.size };
    if (obj.httpMetadata?.contentType) out.contentType = obj.httpMetadata.contentType;
    if (obj.httpMetadata?.cacheControl) out.cacheControl = obj.httpMetadata.cacheControl;
    return out;
  }

  async delete(key: string): Promise<void> {
    await this.bucket.delete(key);
  }
}
