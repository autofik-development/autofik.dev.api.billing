import { ObjectId } from 'mongodb';
import {
  Column,
  CreateDateColumn,
  Entity,
  ObjectIdColumn,
  UpdateDateColumn,
} from 'typeorm';
import type { BillingStatus } from '../enum';

@Entity('billings')
export class BillingEntity {
  @ObjectIdColumn()
  id!: ObjectId;

  @Column()
  userId!: string;

  @Column()
  amount!: number;

  @Column()
  currency!: string;

  @Column({ nullable: true })
  description?: string;

  @Column()
  status!: BillingStatus;

  @Column({ nullable: true })
  dueAt?: Date;

  @Column({ nullable: true })
  paidAt?: Date;

  @CreateDateColumn()
  createdAt!: Date;

  @UpdateDateColumn()
  updatedAt!: Date;
}

export interface Billing {
  id: string;
  userId: string;
  amount: number;
  currency: string;
  description?: string;
  status: BillingStatus;
  dueAt?: string;
  paidAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface CreateBillingInput {
  userId: string;
  amount: number;
  currency: string;
  description?: string;
  dueAt?: string;
}
