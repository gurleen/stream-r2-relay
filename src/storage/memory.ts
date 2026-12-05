import type { ObjectStore, PutOptions, StoredObject } from "./object-store";

export interface MemoryObject {
  bytes: Uint8Array;
  opts: PutOptions;
}

/** In-memory store for tests. Records the order of writes in `log`. */
export class MemoryObjectStore implements ObjectStore {
  readonly objects = new Map<string, MemoryObject>();
  readonly log: Array<{ op: "put" | "delete"; key: string }> = [];

  async put(key: string, body: ArrayBuffer | Uint8Array<ArrayBuffer> | string, opts: PutOptions): Promise<void> {
    const bytes =
      typeof body === "string" ? new TextEncoder().encode(body) : new Uint8Array(body instanceof ArrayBuffer ? body : body.slice());
    this.objects.set(key, { bytes, opts });
    this.log.push({ op: "put", key });
  }

  async get(key: string): Promise<StoredObject | null> {
    const o = this.objects.get(key);
    if (!o) return null;
    return {
      body: new Response(o.bytes.slice()).body!,
      contentType: o.opts.contentType,
      cacheControl: o.opts.cacheControl,
      size: o.bytes.byteLength,
    };
  }

  async delete(key: string): Promise<void> {
    this.objects.delete(key);
    this.log.push({ op: "delete", key });
  }

  text(key: string): string | undefined {
    const o = this.objects.get(key);
    return o ? new TextDecoder().decode(o.bytes) : undefined;
  }
}
