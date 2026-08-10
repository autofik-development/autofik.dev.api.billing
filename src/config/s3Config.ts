export interface S3Config {
  region: string;
  bucket: string;
  publicUrl?: string;
  endpoint?: string;
  forcePathStyle: boolean;
  accessKeyId?: string;
  secretAccessKey?: string;
}

export const s3Config = (): S3Config => ({
  region: process.env.S3_REGION ?? 'us-west-2',
  bucket: process.env.S3_BUCKET_NAME ?? '',
  publicUrl: process.env.S3_FILE_URL || undefined,
  endpoint: process.env.S3_ENDPOINT || undefined,
  forcePathStyle: process.env.S3_FORCE_PATH_STYLE === 'true',
  accessKeyId: process.env.S3_ACCESS_KEY_ID || undefined,
  secretAccessKey: process.env.S3_SECRET_ACCESS_KEY || undefined,
});
