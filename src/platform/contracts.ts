export type ApiCode =
  | "OK"
  | "EMPTY"
  | "NOT_IMPLEMENTED"
  | "UNAUTHENTICATED"
  | "SESSION_EXPIRED"
  | "VALIDATION_ERROR"
  | "INTERNAL_ERROR"
  | "QUOTA_EXCEEDED"
  | "UPLOAD_PAUSED"
  | "VERSION_CONFLICT"
  | "SCHOOL_MISMATCH"
  | "BACKUP_INVALID"
  | "SYNC_BATCH_PENDING"
  | "INVITE_REQUIRED"
  | "INVITE_INVALID"
  | "MFA_REQUIRED"
  | "FORBIDDEN";

export interface ApiResponse<T> {
  ok: boolean;
  code: ApiCode;
  message: string;
  data: T | null;
}
