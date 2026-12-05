/**
 * Storage abstraction. The relay and the edge Worker only talk to this
 * interface, so storage can move from the R2 binding to any S3-compatible
 * service (R2's S3 API, Backblaze B2, ...) by configuration (exit plan).
 */
export interface PutOptions {
  contentType: string;
  cacheControl: string;
}

export interface StoredObject {
  body: ReadableStream<Uint8Array>;
  contentType?: string;
  cacheControl?: string;
  etag?: string;
  size?: number;
}

export interface ObjectStore {
  put(key: string, body: ArrayBuffer | Uint8Array<ArrayBuffer> | string, opts: PutOptions): Promise<void>;
  get(key: string): Promise<StoredObject | null>;
  delete(key: string): Promise<void>;
}
