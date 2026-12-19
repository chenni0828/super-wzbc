import type { ApiResponse } from "../../platform/contracts";
import { invokeBackend } from "../../platform/tauriBridge";
import { invalidateQuestionBankSnapshots } from "../question-bank/useQuestionBankEntryStatus";
import type { ExamsListResponse, ExamsQuery } from "./types";

export function listExams(
  query?: ExamsQuery
): Promise<ApiResponse<ExamsListResponse>> {
  return invokeBackend<ExamsListResponse>(
    "exams_list",
    query ? { query } : undefined,
    () => ({
      ok: true,
      code: "EMPTY",
      message: "尚未同步教务考试安排数据",
      data: {
        semesterLabel: null,
        items: [],
        lastSyncedAt: null,
      },
    })
  );
}

export async function refreshExams(
  query?: ExamsQuery
): Promise<ApiResponse<ExamsListResponse>> {
  const result = await invokeBackend<ExamsListResponse>(
    "exams_refresh",
    query ? { query } : undefined,
    () => ({
      ok: false,
      code: "NOT_IMPLEMENTED",
      message: "教务考试安排同步接口已预留，待接入教务会话与 kscx 接口",
      data: null,
    })
  );
  if (result.ok) invalidateQuestionBankSnapshots();
  return result;
}
