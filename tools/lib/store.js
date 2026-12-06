// The hostr-archives bucket in RustFS. Archives are private objects; users get
// a presigned GET URL whose host and bucket prefix are swapped for the public
// archive route. Traefik undoes that swap (path and Host) before RustFS sees
// the request, so the signature still matches.
import {
  S3Client, GetObjectCommand, HeadObjectCommand, ListObjectsV2Command, DeleteObjectsCommand,
} from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

export const LINK_TTL_SECONDS = 7 * 24 * 60 * 60; // SigV4's maximum.

export function storeFromEnv(env = process.env) {
  const required = ['S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY'];
  const missing = required.filter((k) => !env[k]);
  if (missing.length) throw new Error(`Missing environment: ${missing.join(', ')}`);

  const credentials = {
    accessKeyId: env.S3_ACCESS_KEY_ID,
    secretAccessKey: env.S3_SECRET_ACCESS_KEY,
  };
  const region = env.S3_REGION || 'ie-1';
  // Where this tool reaches RustFS (may be an internal address)…
  const endpoint = env.S3_ENDPOINT || 'https://objects.cremin.cloud';
  // …and the host Traefik presents to RustFS for public downloads, which is
  // the host the URL must be signed for.
  const signingEndpoint = env.S3_SIGNING_ENDPOINT || 'https://objects.cremin.cloud';

  return {
    bucket: env.ARCHIVE_BUCKET || 'hostr-archives',
    publicBase: (env.ARCHIVE_PUBLIC_URL || 'https://download.hostr.co/archive').replace(/\/$/, ''),
    signingEndpoint: signingEndpoint.replace(/\/$/, ''),
    client: new S3Client({
      region, endpoint, credentials, forcePathStyle: true,
    }),
    signer: new S3Client({
      region, endpoint: signingEndpoint, credentials, forcePathStyle: true,
    }),
  };
}

export async function upload(store, key, body, { filename, metadata, onProgress }) {
  const job = new Upload({
    client: store.client,
    params: {
      Bucket: store.bucket,
      Key: key,
      Body: body,
      ContentType: 'application/zip',
      ContentDisposition: `attachment; filename="${filename}"`,
      // Keep multi-GB zips out of the CDN's edge cache.
      CacheControl: 'private, no-store',
      Metadata: metadata,
    },
    partSize: 64 * 1024 * 1024,
    queueSize: 4,
  });
  if (onProgress) job.on('httpUploadProgress', onProgress);
  return job.done();
}

export async function publicUrl(store, key) {
  const signed = await getSignedUrl(
    store.signer,
    new GetObjectCommand({ Bucket: store.bucket, Key: key }),
    { expiresIn: LINK_TTL_SECONDS },
  );
  const prefix = `${store.signingEndpoint}/${store.bucket}/`;
  if (!signed.startsWith(prefix)) throw new Error(`Unexpected presigned URL: ${signed}`);
  return `${store.publicBase}/${signed.slice(prefix.length)}`;
}

export async function listObjects(store) {
  const objects = [];
  let ContinuationToken;
  do {
    const page = await store.client.send(new ListObjectsV2Command({
      Bucket: store.bucket, ContinuationToken,
    }));
    objects.push(...(page.Contents || []));
    ContinuationToken = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (ContinuationToken);
  return objects;
}

export async function head(store, key) {
  return store.client.send(new HeadObjectCommand({ Bucket: store.bucket, Key: key }));
}

export async function deleteKeys(store, keys) {
  for (let i = 0; i < keys.length; i += 1000) {
    await store.client.send(new DeleteObjectsCommand({
      Bucket: store.bucket,
      Delete: { Objects: keys.slice(i, i + 1000).map((Key) => ({ Key })) },
    }));
  }
}
