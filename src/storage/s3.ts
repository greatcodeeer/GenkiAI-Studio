import { S3Client, PutObjectCommand } from "@aws-sdk/client-s3";
import type { S3Config } from "../shared/config.js";
import { createLayerLogger } from "../shared/logger.js";

const log = createLayerLogger("s3");

export class S3UploadService {
  private client: S3Client;
  private bucket: string;
  private prefix: string;
  private region: string;

  constructor(config: S3Config) {
    this.bucket = config.bucket;
    this.region = config.region;
    this.prefix = config.prefix ?? "chat-attachments";
    this.client = new S3Client({
      region: this.region,
      credentials: {
        accessKeyId: config.access_key_id,
        secretAccessKey: config.secret_access_key,
      },
    });
    log.info({ bucket: this.bucket, region: this.region, prefix: this.prefix }, "S3UploadService initialized");
  }

  /**
   * Upload attachments to S3 in parallel.
   * Returns Map<originalName, s3Url>.
   */
  async uploadAttachments(
    sessionKey: string,
    attachments: Array<{ name: string; buffer: Buffer; contentType: string }>,
  ): Promise<Map<string, string>> {
    const result = new Map<string, string>();
    if (attachments.length === 0) return result;

    const sanitizedSession = sessionKey.replace(/[:@]/g, "/");
    const timestamp = Date.now();

    const uploads = attachments.map(async (att) => {
      const sanitizedName = att.name.replace(/[^a-zA-Z0-9._-]/g, "_");
      const key = `${this.prefix}/${sanitizedSession}/${timestamp}_${sanitizedName}`;

      try {
        await this.client.send(
          new PutObjectCommand({
            Bucket: this.bucket,
            Key: key,
            Body: att.buffer,
            ContentType: att.contentType,
            ACL: "public-read",
          }),
        );

        const url = `https://${this.bucket}.s3.${this.region}.amazonaws.com/${key}`;
        result.set(att.name, url);
        log.info({ name: att.name, key, size: att.buffer.length }, "Attachment uploaded to S3");
      } catch (err) {
        log.warn({ name: att.name, key, err }, "Failed to upload attachment to S3");
      }
    });

    await Promise.all(uploads);
    return result;
  }
}
