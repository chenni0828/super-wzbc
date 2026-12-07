export type ApiCode =
  | "OK"
  | "EMPTY"
  | "NOT_IMPLEMENTED"
  | "UNAUTHENTICATED"
  | "SESSION_EXPIRED"
  | "VALIDATION_ERROR"
  | "INTERNAL_ERROR";

export interface ApiResponse<T> {
  ok: boolean;
  code: ApiCode;
  message: string;
  data: T | null;
}
