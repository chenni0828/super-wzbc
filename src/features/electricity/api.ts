import type { ApiResponse } from "../../platform/contracts";
import { invokeBackend } from "../../platform/tauriBridge";
import type {
  ElectricityDetail,
  ElectricityPreferencesInput,
  ElectricitySummary,
} from "./types";

function createEmptySummary(): ElectricitySummary {
  return {
    roomLabel: null,
    customRoomAlias: null,
    remainingKwh: null,
    avgDailyKwh: null,
    estimatedDaysLeft: null,
    predictedDepletionAt: null,
    totalUsedKwh: null,
    totalRechargedKwh: null,
    latestReadingDate: null,
    tariffCnyPerKwh: null,
    lastSyncedAt: null,
  };
}

export function getElectricitySummary(): Promise<ApiResponse<ElectricitySummary>> {
  return invokeBackend<ElectricitySummary>(
    "electricity_get_summary",
    undefined,
    () => ({
      ok: true,
      code: "EMPTY",
      message: "尚未同步宿舍电费数据",
      data: createEmptySummary(),
    })
  );
}

export function getElectricityDetail(): Promise<ApiResponse<ElectricityDetail>> {
  return invokeBackend<ElectricityDetail>(
    "electricity_get_detail",
    undefined,
    () => ({
      ok: true,
      code: "EMPTY",
      message: "电费详情尚未接入后端服务",
      data: {
        summary: createEmptySummary(),
        usageRecords: [],
        rechargeRecords: [],
      },
    })
  );
}

export function saveElectricityPreferences(
  input: ElectricityPreferencesInput
): Promise<ApiResponse<ElectricitySummary>> {
  return invokeBackend<ElectricitySummary>(
    "electricity_save_preferences",
    { input },
    () => ({
      ok: false,
      code: "NOT_IMPLEMENTED",
      message: "电费本地显示偏好保存接口已预留，待接入本地配置存储",
      data: null,
    })
  );
}

export function refreshElectricity(): Promise<ApiResponse<ElectricityDetail>> {
  return invokeBackend<ElectricityDetail>(
    "electricity_refresh",
    undefined,
    () => ({
      ok: false,
      code: "NOT_IMPLEMENTED",
      message: "电费刷新接口已预留，待接入 PHPSESSID 会话与电控查询服务",
      data: null,
    })
  );
}
