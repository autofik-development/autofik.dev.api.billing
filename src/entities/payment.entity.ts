import { ObjectId } from 'mongodb';
import { Column, Entity, ObjectIdColumn } from 'typeorm';
import type { PaymentStatus } from '../enum';

@Entity('billing_payment_transactions')
export class PaymentTransactionEntity {
  @ObjectIdColumn()
  id!: ObjectId;

  @Column()
  billingId!: ObjectId;

  @Column()
  userId!: string;

  @Column()
  amount!: number;

  @Column()
  currency!: string;

  @Column({ nullable: true })
  transactionHash?: string;

  @Column({ nullable: true })
  receiptUrl?: string;

  @Column({ nullable: true })
  receiptKey?: string;

  @Column()
  status!: PaymentStatus;

  @Column({ nullable: true })
  paidAt?: string | Date;

  @Column({ nullable: true })
  paidAtMs?: number;

  @Column()
  createdAt!: string | Date;

  @Column({ nullable: true })
  createdAtMs?: number;
}

export interface PaymentTransaction {
  id: string;
  billingId: string;
  userId: string;
  amount: number;
  currency: string;
  transactionHash?: string;
  receiptUrl?: string;
  receiptKey?: string;
  status: PaymentStatus;
  paidAt?: string;
  createdAt: string;
}

export interface CreatePaymentInput {
  billingId: string;
  receiptUrl?: string;
  receiptKey?: string;
  transactionHash?: string;
}
