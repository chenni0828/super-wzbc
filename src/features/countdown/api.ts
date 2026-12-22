import type { ApiResponse } from "../../platform/contracts";
import { invokeBackend } from "../../platform/tauriBridge";
import type {
  CountdownExamCandidate,
  CountdownItem,
  CountdownOverviewSummary,
  CountdownUpsertInput,
} from "./types";
import { invalidateCountdownSnapshots } from "./useCountdownEntryStatus";

export function listCountdowns(): Promise<ApiResponse<CountdownItem[]>> {
  return invokeBackend<CountdownItem[]>("countdown_list", undefined, () => ({
    ok: true,
    code: "EMPTY",
    message: "尚未添加关键日子",
    data: [],
  }));
}

export function getCountdownOverview(): Promise<
  ApiResponse<CountdownOverviewSummary>
> {
  return invokeBackend<CountdownOverviewSummary>(
    "countdown_get_overview",
    undefined,
    () => ({
      ok: true,
      code: "EMPTY",
      message: "尚未添加关键日子",
      data: {
        totalCount: 0,
        upcomingCount: 0,
        featuredItem: null,
        featuredEffectiveDate: null,
        featuredDaysDiff: null,
      },
    })
  );
}

export function listCountdownExamCandidates(): Promise<
  ApiResponse<CountdownExamCandidate[]>
> {
  return invokeBackend<CountdownExamCandidate[]>(
    "countdown_list_exam_candidates",
    undefined,
    () => ({
      ok: true,
      code: "EMPTY",
      message: "暂无可导入的教务考试",
      data: [],
    })
  );
}

export async function upsertCountdown(
  input: CountdownUpsertInput
): Promise<ApiResponse<CountdownItem>> {
  const res = await invokeBackend<CountdownItem>(
    "countdown_upsert",
    { input },
    () => ({
      ok: false,
      code: "NOT_IMPLEMENTED",
      message: "倒计时保存接口仅在桌面/移动端应用内可用",
      data: null,
    })
  );
  if (res.ok) invalidateCountdownSnapshots();
  return res;
}

export async function toggleCountdownPin(
  id: string,
  isPinned: boolean
): Promise<ApiResponse<CountdownItem>> {
  const res = await invokeBackend<CountdownItem>(
    "countdown_toggle_pin",
    { input: { id, isPinned } },
    () => ({
      ok: false,
      code: "NOT_IMPLEMENTED",
      message: "倒计时置顶接口仅在桌面/移动端应用内可用",
      data: null,
    })
  );
  if (res.ok) invalidateCountdownSnapshots();
  return res;
}

export async function deleteCountdown(id: string): Promise<ApiResponse<boolean>> {
  const res = await invokeBackend<boolean>(
    "countdown_delete",
    { input: { id } },
    () => ({
      ok: false,
      code: "NOT_IMPLEMENTED",
      message: "倒计时删除接口仅在桌面/移动端应用内可用",
      data: null,
    })
  );
  if (res.ok) invalidateCountdownSnapshots();
  return res;
}
