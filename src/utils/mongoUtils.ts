import { BadRequestException } from '@nestjs/common';
import { ObjectId } from 'mongodb';

export function assertObjectId(value: string, field: string): void {
  if (!ObjectId.isValid(value)) {
    throw new BadRequestException(`${field} is invalid`);
  }
}
