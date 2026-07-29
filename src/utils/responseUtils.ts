export interface ApiSuccessResponse<T> {
  status: 'success';
  message: string;
  code: string;
  data: T;
}

export function successResponse<T>(
  data: T,
  message: string,
  code: string,
): ApiSuccessResponse<T> {
  return { status: 'success', message, code, data };
}
