import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import type { Request, Response } from 'express';

@Catch()
export class GlobalExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(GlobalExceptionFilter.name);

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<Request>();

    const isHttpException = exception instanceof HttpException;
    // Express/body-parser raise plain http-errors objects (e.g. 413 payload too
    // large) that are not Nest HttpExceptions; they are client errors, not 500s.
    const clientErrorStatus = isHttpException
      ? undefined
      : exposedClientErrorStatus(exception);
    const isExpectedError = isHttpException || clientErrorStatus !== undefined;
    const httpStatus = isHttpException
      ? exception.getStatus()
      : (clientErrorStatus ?? HttpStatus.INTERNAL_SERVER_ERROR);

    const message = isHttpException
      ? extractMessage(exception)
      : clientErrorStatus !== undefined
        ? (exception as Error).message
        : 'Internal server error';

    const exceptionName =
      exception instanceof Error ? exception.constructor.name : 'UnknownError';

    const logLine = `[${exceptionName}] ${request.method} ${request.url} -> ${httpStatus} ${message}`;

    if (isExpectedError) {
      // Expected errors (validation, not-found, forbidden, ...): traceable but not alert-worthy.
      this.logger.warn(logLine);
    } else {
      this.logger.error(
        `${logLine}${exception instanceof Error && exception.stack ? `\n${exception.stack}` : ''}`,
      );
    }

    response.status(httpStatus).json({
      status: 'error',
      message,
      code: HttpStatus[httpStatus] ?? 'ERROR',
      data: null,
    });
  }
}

function exposedClientErrorStatus(exception: unknown): number | undefined {
  const candidate = exception as
    | { status?: unknown; expose?: unknown; message?: unknown }
    | null
    | undefined;

  return typeof candidate?.status === 'number' &&
    candidate.status >= 400 &&
    candidate.status < 500 &&
    candidate.expose === true &&
    typeof candidate.message === 'string'
    ? candidate.status
    : undefined;
}

function extractMessage(exception: HttpException): string {
  const response = exception.getResponse();

  if (typeof response === 'string') {
    return response;
  }

  const message = (response as { message?: string | string[] }).message;

  return Array.isArray(message)
    ? message.join(', ')
    : (message ?? exception.message);
}
