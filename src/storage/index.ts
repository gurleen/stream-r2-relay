import type { Env } from "../env";
import type { ObjectStore } from "./object-store";
import { R2ObjectStore } from "./r2";
import { S3ObjectStore } from "./s3";

export type { ObjectStore, PutOptions, StoredObject } from "./object-store";

/** S3 API when S3_ENDPOINT is configured, otherwise the R2 binding. */
export function storeFromEnv(env: Env): ObjectStore {
  if (env.S3_ENDPOINT) {
    if (!env.S3_BUCKET || !env.S3_ACCESS_KEY_ID || !env.S3_SECRET_ACCESS_KEY) {
      throw new Error("S3_ENDPOINT set but S3_BUCKET / S3_ACCESS_KEY_ID / S3_SECRET_ACCESS_KEY missing");
    }
    return new S3ObjectStore({
      endpoint: env.S3_ENDPOINT,
      bucket: env.S3_BUCKET,
      accessKeyId: env.S3_ACCESS_KEY_ID,
      secretAccessKey: env.S3_SECRET_ACCESS_KEY,
      region: env.S3_REGION ?? "auto",
    });
  }
  return new R2ObjectStore(env.BUCKET);
}
