import {
  ArgumentsHost,
  BadRequestException,
  ForbiddenException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { GlobalExceptionFilter } from '../../src/utils/global-exception.filter';

describe('GlobalExceptionFilter', () => {
  let filter: GlobalExceptionFilter;
  let jsonMock: jest.Mock;
  let statusMock: jest.Mock;
  let host: ArgumentsHost;
  let warnSpy: jest.SpyInstance;
  let errorSpy: jest.SpyInstance;

  beforeEach(() => {
    filter = new GlobalExceptionFilter();
    jsonMock = jest.fn();
    statusMock = jest.fn().mockReturnValue({ json: jsonMock });

    host = {
      switchToHttp: () => ({
        getResponse: () => ({ status: statusMock }),
        getRequest: () => ({ method: 'GET', url: '/billing/missing' }),
      }),
    } as unknown as ArgumentsHost;

    warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('logs a NotFoundException as a warning tagged with the exception name, route, and message', () => {
    filter.catch(new NotFoundException('Billing billing-1 not found'), host);

    expect(warnSpy).toHaveBeenCalledWith(
      '[NotFoundException] GET /billing/missing -> 404 Billing billing-1 not found',
    );
    expect(errorSpy).not.toHaveBeenCalled();
    expect(statusMock).toHaveBeenCalledWith(404);
    expect(jsonMock).toHaveBeenCalledWith({
      status: 'error',
      message: 'Billing billing-1 not found',
      code: 'NOT_FOUND',
      data: null,
    });
  });

  it('logs a BadRequestException as a warning and returns its message', () => {
    filter.catch(new BadRequestException('planId is required'), host);

    expect(warnSpy).toHaveBeenCalledWith(
      '[BadRequestException] GET /billing/missing -> 400 planId is required',
    );
    expect(statusMock).toHaveBeenCalledWith(400);
    expect(jsonMock).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'planId is required',
        code: 'BAD_REQUEST',
      }),
    );
  });

  it('logs a ForbiddenException as a warning and returns its message', () => {
    filter.catch(
      new ForbiddenException('Subscription belongs to another user'),
      host,
    );

    expect(warnSpy).toHaveBeenCalledWith(
      '[ForbiddenException] GET /billing/missing -> 403 Subscription belongs to another user',
    );
    expect(statusMock).toHaveBeenCalledWith(403);
  });

  it('joins array-style validation messages with a comma', () => {
    filter.catch(
      new BadRequestException({
        message: ['amount must be a positive number', 'currency is required'],
      }),
      host,
    );

    expect(warnSpy).toHaveBeenCalledWith(
      '[BadRequestException] GET /billing/missing -> 400 amount must be a positive number, currency is required',
    );
    expect(jsonMock).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'amount must be a positive number, currency is required',
      }),
    );
  });

  it('logs an unexpected error at error level with its stack trace and hides its message from the client', () => {
    const unexpected = new Error('Cannot read property of undefined');

    filter.catch(unexpected, host);

    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        '[Error] GET /billing/missing -> 500 Internal server error',
      ),
    );
    const [loggedMessage] = errorSpy.mock.calls[0] as [string];
    expect(loggedMessage).toContain(unexpected.stack);
    expect(warnSpy).not.toHaveBeenCalled();
    expect(statusMock).toHaveBeenCalledWith(500);
    expect(jsonMock).toHaveBeenCalledWith({
      status: 'error',
      message: 'Internal server error',
      code: 'INTERNAL_SERVER_ERROR',
      data: null,
    });
  });

  it('logs a thrown non-Error value as UnknownError without crashing', () => {
    filter.catch('a raw string was thrown', host);

    expect(errorSpy).toHaveBeenCalledWith(
      '[UnknownError] GET /billing/missing -> 500 Internal server error',
    );
    expect(statusMock).toHaveBeenCalledWith(500);
  });
});
