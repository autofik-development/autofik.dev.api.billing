import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { extname } from 'path';
import { s3Config } from '../config/s3.config';
import { errorMessage, errorStack } from './error.util';

export interface UploadedReceipt {
  receiptKey: string;
  receiptUrl: string;
}

export interface UploadableFile {
  originalname: string;
  mimetype: string;
  buffer: Buffer;
  size: number;
}

@Injectable()
export class S3Service {
  private readonly logger = new Logger(S3Service.name);
  private readonly config = s3Config();
  private readonly client = new S3Client({
    region: this.config.region,
    endpoint: this.config.endpoint,
    forcePathStyle: this.config.forcePathStyle,
    credentials:
      this.config.accessKeyId && this.config.secretAccessKey
        ? {
            accessKeyId: this.config.accessKeyId,
            secretAccessKey: this.config.secretAccessKey,
          }
        : undefined,
  });

  async uploadPaymentReceipt(file: UploadableFile): Promise<UploadedReceipt> {
    if (!this.config.bucket) {
      throw new BadRequestException('AWS_S3_BUCKET is required');
    }

    if (!this.config.region) {
      throw new Error('S3_REGION is required to upload payment receipts');
    }

    const key = this.buildReceiptKey(file.originalname);

    try {
      await this.client.send(
        new PutObjectCommand({
          Bucket: this.config.bucket,
          Key: key,
          Body: file.buffer,
          ContentType: file.mimetype,
        }),
      );
    } catch (error) {
      this.logger.error(
        `S3 upload failed bucket=${this.config.bucket} key=${key}: ${errorMessage(error)}`,
        errorStack(error),
      );

      throw error;
    }

    return {
      receiptKey: key,
      receiptUrl: this.buildReceiptUrl(key),
    };
  }

  private buildReceiptKey(originalName: string): string {
    // The client controls the filename; only a short alphanumeric extension may reach the object key.
    const rawExtension = extname(originalName).toLowerCase();
    const extension = /^\.[a-z0-9]{1,16}$/.test(rawExtension)
      ? rawExtension
      : '';
    return `billing-receipts/${new Date().toISOString().slice(0, 10)}/${randomUUID()}${extension}`;
  }

  private buildReceiptUrl(key: string): string {
    if (this.config.publicUrl) {
      return `${this.config.publicUrl.replace(/\/$/, '')}/${key}`;
    }

    return `https://${this.config.bucket}.s3.${this.config.region}.amazonaws.com/${key}`;
  }
}
