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
          return [key, cambodiaTime(new Date(timestamp))];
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

// Cambodia observes UTC+07:00 year-round. Use UTC accessors to ignore host TZ.
const offset = 7 * 60 * 60 * 1000;

export function cambodiaTime(date: Date): string {
  const local = new Date(date.getTime() + offset);
  return local.toISOString().slice(0, 19).replace('T', ' ');
}

export function parseTimestamp(value: Date | string): Date {
  if (value instanceof Date) return value;
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value)) {
    return new Date(value.replace(' ', 'T') + '+07:00');
  }
  return new Date(value);
}

// The numeric companion preserves precision and chronological ordering within each second.
export function storeDates<T extends object>(fields: T, legacy = false) {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (!legacy && value instanceof Date) {
      result[key] = cambodiaTime(value);
      result[key + 'Ms'] = value.getTime();
    } else if (value !== undefined) {
      result[key] = value;
    }
  }
  return result as { [K in keyof T]: T[K] extends Date ? string | Date : T[K] };
}

export function readIso(value?: string | Date | null, ms?: number): string | undefined {
  if (value == null) return undefined;
  return (typeof ms === 'number' ? new Date(ms) : parseTimestamp(value)).toISOString();
}

export function createdTime(row: { createdAt: Date | string; createdAtMs?: number }): number {
  return row.createdAt instanceof Date ? row.createdAt.getTime() : row.createdAtMs ?? parseTimestamp(row.createdAt).getTime();
}
