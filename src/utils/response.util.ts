export interface ApiSuccessResponse<T> {
  status: 'success';
  message: string;
  code: string;
  data: T;
}

const dateOnlyFields = new Set([
  'createdAt',
  'updatedAt',
  'approvedAt',
  'startAt',
  'expAt',
  'approvalDeadline',
  'dueAt',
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
        dateOnlyFields.has(key) &&
        typeof field === 'string' &&
        /^\d{4}-\d{2}-\d{2}T/.test(field)
      ) {
        const timestamp = Date.parse(field);
        if (Number.isFinite(timestamp)) {
          return [key, new Date(timestamp).toISOString().slice(0, 10)];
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
