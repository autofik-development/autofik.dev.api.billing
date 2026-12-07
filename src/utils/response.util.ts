export interface ApiSuccessResponse<T> {
  status: 'success';
  message: string;
  code: string;
  data: T;
}

const timestampFields = new Set([
  'createdAt',
  'updatedAt',
  'approvedAt',
  'startAt',
  'expAt',
  'approvalDeadline',
  'paidAt',
  'requestedAt',
  'expiredAt',
  'previousExpAt',
  'dueAt',
  'cancelledAt',
  'consumedAt',
]);

function formatResponseDates(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(formatResponseDates);
  if (
    value === null ||
    typeof value !== 'object' ||
    Object.getPrototypeOf(value) !== Object.prototype
  ) {
    return value;
  }

  return Object.fromEntries(
    Object.entries(value).map(([key, field]) => {
      if (
        timestampFields.has(key) &&
        (field instanceof Date ||
          (typeof field === 'string' &&
        /^\d{4}-\d{2}-\d{2}(?:$|T)/.test(field)))
      ) {
        const timestamp = field instanceof Date ? field.getTime() : Date.parse(field);
        if (Number.isFinite(timestamp)) {
          return [key, new Date(timestamp).toISOString().slice(0, 19).replace('T', ' ')];
        }
      }
      return [key, formatResponseDates(field)];
    }),
  );
}

export function successResponse<T>(
  data: T,
  message: string,
  code: string,
): ApiSuccessResponse<T> {
  return { status: 'success', message, code, data: formatResponseDates(data) as T };
}

/** Serialize MongoDB Date values and support legacy date strings. */
export function toIsoTimestamp(value?: Date | string | null): string | undefined {
  return value instanceof Date
    ? value.toISOString()
    : (value ?? undefined);
}
