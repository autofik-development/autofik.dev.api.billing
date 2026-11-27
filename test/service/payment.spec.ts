import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { Billing } from '../../src/entities/billing.entity';
import { PaymentTransaction } from '../../src/entities/payment.entity';
import { BillingRepository } from '../../src/repository/billing.repository';
import { PaymentRepository } from '../../src/repository/payment.repository';
import { S3Service, UploadableFile } from '../../src/utils/s3.service';
import { PaymentService } from '../../src/service/payment.service';
import { TelegramService } from '../../src/service/telegram.service';

describe('PaymentService', () => {
  let service: PaymentService;
  let paymentRepository: jest.Mocked<PaymentRepository>;
  let billingRepository: jest.Mocked<BillingRepository>;
  let s3Service: jest.Mocked<S3Service>;
  let telegram: jest.Mocked<TelegramService>;

  const validBillingId = '507f1f77bcf86cd799439011';

  const pendingBilling: Billing = {
    id: validBillingId,
    userId: 'user-1',
    userRole: 'GARAGE',
    subscriptionId: 'sub-1',
    planId: 'plan-1',
    tier: 'Standard',
    amount: 20,
    currency: 'USD',
    status: 'PENDING',
    billingState: 'RENEWAL',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  beforeEach(() => {
    paymentRepository = {
      createPayment: jest.fn(),
      findLatestForBilling: jest.fn(),
      updatePaymentStatus: jest.fn(),
    } as unknown as jest.Mocked<PaymentRepository>;

    billingRepository = {
      findById: jest.fn(),
    } as unknown as jest.Mocked<BillingRepository>;

    s3Service = {
      uploadPaymentReceipt: jest.fn(),
    } as unknown as jest.Mocked<S3Service>;

    telegram = {
      notifyPayment: jest.fn().mockResolvedValue(undefined),
    } as unknown as jest.Mocked<TelegramService>;

    service = new PaymentService(
      paymentRepository,
      billingRepository,
      s3Service,
      telegram,
    );
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('submitPayment', () => {
    it('throws BadRequestException for a malformed billingId', async () => {
      await expect(
        service.submitPayment('user-1', { billingId: 'not-an-object-id' }),
      ).rejects.toThrow(new BadRequestException('billingId is invalid'));
      expect(billingRepository.findById).not.toHaveBeenCalled();
    });

    it('throws BadRequestException for an empty billingId', async () => {
      await expect(
        service.submitPayment('user-1', { billingId: '' }),
      ).rejects.toThrow(BadRequestException);
    });

    it('throws NotFoundException when the billing row does not exist', async () => {
      billingRepository.findById.mockResolvedValue(undefined);

      await expect(
        service.submitPayment('user-1', { billingId: validBillingId }),
      ).rejects.toThrow(NotFoundException);
    });

    it('throws ForbiddenException when the billing row belongs to another user', async () => {
      billingRepository.findById.mockResolvedValue(pendingBilling);

      await expect(
        service.submitPayment('someone-else', { billingId: validBillingId }),
      ).rejects.toThrow(ForbiddenException);
    });

    it('throws BadRequestException when the billing row is not a pending request', async () => {
      billingRepository.findById.mockResolvedValue({
        ...pendingBilling,
        status: 'PAID',
      });

      await expect(
        service.submitPayment('user-1', { billingId: validBillingId }),
      ).rejects.toThrow(BadRequestException);
    });

    it('throws BadRequestException when neither receipt nor transactionHash is provided', async () => {
      billingRepository.findById.mockResolvedValue(pendingBilling);

      await expect(
        service.submitPayment('user-1', { billingId: validBillingId }),
      ).rejects.toThrow(BadRequestException);
    });

    it('uploads the receipt file and creates a payment from the uploaded URL', async () => {
      billingRepository.findById.mockResolvedValue(pendingBilling);
      s3Service.uploadPaymentReceipt.mockResolvedValue({
        receiptKey: 'billing-receipts/2026-08-14/abc.png',
        receiptUrl:
          'https://bucket.s3.amazonaws.com/billing-receipts/2026-08-14/abc.png',
      });
      const createdPayment: PaymentTransaction = {
        id: 'payment-1',
        billingId: validBillingId,
        userId: 'user-1',
        amount: 20,
        currency: 'USD',
        status: 'PENDING',
        receiptUrl:
          'https://bucket.s3.amazonaws.com/billing-receipts/2026-08-14/abc.png',
        receiptKey: 'billing-receipts/2026-08-14/abc.png',
        createdAt: new Date().toISOString(),
      };
      paymentRepository.createPayment.mockResolvedValue(createdPayment);

      const file: UploadableFile = {
        originalname: 'receipt.png',
        mimetype: 'image/png',
        buffer: Buffer.from('89504e470d0a1a0a', 'hex'),
        size: 8,
      };

      const result = await service.submitPayment(
        'user-1',
        { billingId: validBillingId },
        file,
      );

      expect(s3Service.uploadPaymentReceipt).toHaveBeenCalledWith(file);
      expect(paymentRepository.createPayment).toHaveBeenCalledWith(
        expect.objectContaining({
          billingId: validBillingId,
          userId: 'user-1',
          receiptUrl:
            'https://bucket.s3.amazonaws.com/billing-receipts/2026-08-14/abc.png',
          receiptKey: 'billing-receipts/2026-08-14/abc.png',
          status: 'PENDING',
        }),
      );
      expect(result).toEqual({
        billing: pendingBilling,
        payment: createdPayment,
      });
    });

    it('propagates the error and does not create a payment when the S3 upload fails', async () => {
      billingRepository.findById.mockResolvedValue(pendingBilling);
      s3Service.uploadPaymentReceipt.mockRejectedValue(
        new Error('S3 bucket unreachable'),
      );

      const file: UploadableFile = {
        originalname: 'receipt.png',
        mimetype: 'image/png',
        buffer: Buffer.from('89504e470d0a1a0a', 'hex'),
        size: 8,
      };

      await expect(
        service.submitPayment('user-1', { billingId: validBillingId }, file),
      ).rejects.toThrow('S3 bucket unreachable');
      expect(paymentRepository.createPayment).not.toHaveBeenCalled();
    });

    it('propagates the error when persisting the payment fails', async () => {
      billingRepository.findById.mockResolvedValue(pendingBilling);
      paymentRepository.createPayment.mockRejectedValue(
        new Error('duplicate key error'),
      );

      await expect(
        service.submitPayment('user-1', {
          billingId: validBillingId,
          transactionHash: '0xabc',
        }),
      ).rejects.toThrow('duplicate key error');
    });

    it('accepts a transactionHash without a receipt file', async () => {
      billingRepository.findById.mockResolvedValue(pendingBilling);
      const createdPayment: PaymentTransaction = {
        id: 'payment-1',
        billingId: validBillingId,
        userId: 'user-1',
        amount: 20,
        currency: 'USD',
        status: 'PENDING',
        transactionHash: '0xabc',
        createdAt: new Date().toISOString(),
      };
      paymentRepository.createPayment.mockResolvedValue(createdPayment);

      const result = await service.submitPayment('user-1', {
        billingId: validBillingId,
        transactionHash: '0xabc',
      });

      expect(s3Service.uploadPaymentReceipt).not.toHaveBeenCalled();
      expect(paymentRepository.createPayment).toHaveBeenCalledWith(
        expect.objectContaining({
          transactionHash: '0xabc',
          status: 'PENDING',
        }),
      );
      expect(result.payment).toBe(createdPayment);
    });

    it('tells the admins on Telegram with the receipt photo and the request details', async () => {
      billingRepository.findById.mockResolvedValue({
        ...pendingBilling,
        tokenCredit: 300,
      });
      s3Service.uploadPaymentReceipt.mockResolvedValue({
        receiptKey: 'billing-receipts/2026-08-14/abc.png',
        receiptUrl: 'https://bucket.example/billing-receipts/2026-08-14/abc.png',
      });
      paymentRepository.createPayment.mockResolvedValue({
        id: 'payment-1',
        billingId: validBillingId,
        userId: 'user-1',
        amount: 20,
        currency: 'USD',
        status: 'PENDING',
        createdAt: new Date().toISOString(),
      });
      const file: UploadableFile = {
        originalname: 'anything.jpg',
        mimetype: 'image/jpeg',
        buffer: Buffer.from('89504e470d0a1a0a', 'hex'),
        size: 8,
      };

      await service.submitPayment('user-1', { billingId: validBillingId }, file);

      expect(telegram.notifyPayment).toHaveBeenCalledWith({
        billingId: validBillingId,
        billingState: 'RENEWAL',
        subscriptionId: 'sub-1',
        userId: 'user-1',
        paymentId: 'payment-1',
        amount: 20,
        currency: 'USD',
        planName: 'Standard',
        tokens: 300,
        transactionHash: undefined,
        // The type the bytes are, not the type the client claimed.
        receipt: {
          buffer: file.buffer,
          mimetype: 'image/png',
          filename: 'receipt.png',
        },
      });
    });

    it('answers the user even when Telegram fails', async () => {
      billingRepository.findById.mockResolvedValue(pendingBilling);
      const createdPayment: PaymentTransaction = {
        id: 'payment-1',
        billingId: validBillingId,
        userId: 'user-1',
        amount: 20,
        currency: 'USD',
        status: 'PENDING',
        transactionHash: '0xabc',
        createdAt: new Date().toISOString(),
      };
      paymentRepository.createPayment.mockResolvedValue(createdPayment);
      telegram.notifyPayment.mockRejectedValue(new Error('telegram down'));

      const result = await service.submitPayment('user-1', {
        billingId: validBillingId,
        transactionHash: '0xabc',
      });

      expect(result.payment).toBe(createdPayment);
    });

    it('does not tell Telegram when the payment is refused', async () => {
      billingRepository.findById.mockResolvedValue({
        ...pendingBilling,
        status: 'PAID',
      });

      await expect(
        service.submitPayment('user-1', {
          billingId: validBillingId,
          transactionHash: '0xabc',
        }),
      ).rejects.toThrow(BadRequestException);
      expect(telegram.notifyPayment).not.toHaveBeenCalled();
    });
  });

  describe('findLatestForBilling', () => {
    it('delegates to the repository', async () => {
      const payment: PaymentTransaction = {
        id: 'payment-1',
        billingId: validBillingId,
        userId: 'user-1',
        amount: 20,
        currency: 'USD',
        status: 'SUCCESS',
        createdAt: new Date().toISOString(),
      };
      paymentRepository.findLatestForBilling.mockResolvedValue(payment);

      const result = await service.findLatestForBilling(validBillingId);

      expect(paymentRepository.findLatestForBilling).toHaveBeenCalledWith(
        validBillingId,
      );
      expect(result).toBe(payment);
    });
  });

  describe('updatePaymentStatus', () => {
    it('delegates to the repository', async () => {
      const paidAt = new Date();
      paymentRepository.updatePaymentStatus.mockResolvedValue(undefined);

      await service.updatePaymentStatus('payment-1', 'SUCCESS', paidAt);

      expect(paymentRepository.updatePaymentStatus).toHaveBeenCalledWith(
        'payment-1',
        'SUCCESS',
        paidAt,
      );
    });
  });
});
