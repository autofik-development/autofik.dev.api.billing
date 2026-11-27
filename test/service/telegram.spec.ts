import {
  TelegramService,
  paymentText,
} from '../../src/service/telegram.service';

describe('TelegramService', () => {
  const env = { ...process.env };
  let fetchMock: jest.SpyInstance;

  const notice = {
    billingId: 'b1',
    billingState: 'PLAN_CHANGE' as const,
    subscriptionId: 'sub-1',
    userId: 'user-1',
    paymentId: 'pay-1',
    amount: 12,
    currency: 'USD',
    planName: 'Starter',
    tokens: 300,
  };

  beforeEach(() => {
    process.env.TELEGRAM_BOT_TOKEN = 'test-bot-token';
    process.env.TELEGRAM_CHAT_ID = '-100123';
    process.env.TELEGRAM_MESSAGE_THREAD_ID = '42';
    fetchMock = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('{"ok":true}', { status: 200 }));
  });

  afterEach(() => {
    process.env = { ...env };
    fetchMock.mockRestore();
  });

  it('sends nothing when the bot token or chat is not set', async () => {
    delete process.env.TELEGRAM_CHAT_ID;

    await new TelegramService().notifyPayment(notice);

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sends a photo receipt with the details as its caption, in the thread', async () => {
    await new TelegramService().notifyPayment({
      ...notice,
      receipt: {
        buffer: Buffer.from([1, 2, 3]),
        mimetype: 'image/png',
        filename: 'receipt.png',
      },
    });

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.telegram.org/bottest-bot-token/sendPhoto');
    const form = init.body as FormData;
    expect(form.get('chat_id')).toBe('-100123');
    expect(form.get('message_thread_id')).toBe('42');
    expect(form.get('caption')).toBe(paymentText(notice));
    expect(form.get('photo')).toBeInstanceOf(Blob);
  });

  it('sends a PDF receipt as a document', async () => {
    await new TelegramService().notifyPayment({
      ...notice,
      receipt: {
        buffer: Buffer.from('%PDF-1.7'),
        mimetype: 'application/pdf',
        filename: 'receipt.pdf',
      },
    });

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toMatch(/\/sendDocument$/);
    expect((init.body as FormData).get('document')).toBeInstanceOf(Blob);
  });

  it('sends a text message when there is no receipt file', async () => {
    await new TelegramService().notifyPayment({
      ...notice,
      transactionHash: 'ABA-1',
    });

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toMatch(/\/sendMessage$/);
    expect(JSON.parse(init.body as string)).toEqual({
      chat_id: '-100123',
      message_thread_id: 42,
      text: paymentText({ ...notice, transactionHash: 'ABA-1' }),
    });
  });

  it('never throws: a Telegram error is only logged', async () => {
    fetchMock.mockResolvedValue(new Response('Bad Request', { status: 400 }));

    await expect(
      new TelegramService().notifyPayment(notice),
    ).resolves.toBeUndefined();
  });

  it('says which kind of request was paid for and leaves out missing values', () => {
    expect(paymentText(notice)).toBe(
      [
        '💰 New plan-change payment submitted',
        'Plan: Starter',
        'Amount: 12 USD',
        'Tokens: 300',
        'User_ID: user-1',
        'Subscription_ID: sub-1',
        'Billing_ID: b1',
        'Payment_ID: pay-1',
      ].join('\n'),
    );
    expect(paymentText({ billingId: 'b2', billingState: 'RENEWAL' })).toBe(
      '💰 New renewal payment submitted\nUser_ID: -\nBilling_ID: b2',
    );
  });
});
