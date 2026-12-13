// The hostr-archives bucket in RustFS. Archives are private objects; users get
// a presigned GET URL whose host and bucket prefix are swapped for the public
// archive route. Traefik undoes that swap (path and Host) before RustFS sees
// the request, so the signature still matches.
import {
  S3Client, GetObjectCommand, HeadObjectCommand, ListObjectsV2Command, DeleteObjectsCommand,
  ListMultipartUploadsCommand, AbortMultipartUploadCommand,
} from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

export const LINK_TTL_SECONDS = 7 * 24 * 60 * 60; // SigV4's maximum.
// The bucket's lifecycle rule deletes archives this long after they're made.
export const OBJECT_LIFETIME_SECONDS = 8 * 24 * 60 * 60;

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

export async function publicUrl(store, key, expiresIn = LINK_TTL_SECONDS) {
  const signed = await getSignedUrl(
    store.signer,
    new GetObjectCommand({ Bucket: store.bucket, Key: key }),
    { expiresIn },
  );
  const prefix = `${store.signingEndpoint}/${store.bucket}/`;
  if (!signed.startsWith(prefix)) throw new Error(`Unexpected presigned URL: ${signed}`);
  return `${store.publicBase}/${signed.slice(prefix.length)}`;
}

export async function listObjects(store, Prefix = undefined) {
  const objects = [];
  let ContinuationToken;
  do {
    const page = await store.client.send(new ListObjectsV2Command({
      Bucket: store.bucket, Prefix, ContinuationToken,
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

// Remove everything under a prefix, including multipart uploads that were
// interrupted (e.g. by a restart mid-build), which the lifecycle rule can't see.
export async function removePrefix(store, prefix) {
  const uploads = await store.client.send(new ListMultipartUploadsCommand({
    Bucket: store.bucket, Prefix: prefix,
  }));
  for (const { Key, UploadId } of uploads.Uploads || []) {
    await store.client.send(new AbortMultipartUploadCommand({
      Bucket: store.bucket, Key, UploadId,
    }));
  }
  await deleteKeys(store, (await listObjects(store, prefix)).map((o) => o.Key));
}
