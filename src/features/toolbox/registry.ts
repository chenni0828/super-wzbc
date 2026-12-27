import type { PinnableFeatureId } from "../../app/navigation";
import {
  isCapabilityEnabled,
  type SchoolCapabilities,
} from "../../platform/schoolConfig";
import type { EntryStatus } from "../../shared/entryStatus";
import { useCountdownEntryStatus } from "../countdown";
import { useElectricityEntryStatus } from "../electricity";
import { useExamsEntryStatus } from "../exams";
import { useLibrarySeatEntryStatus } from "../library-seat";
import { useQuestionBankEntryStatus } from "../question-bank";
import { useScheduleEntryStatus } from "../schedule";
import { useTasksEntryStatus } from "../tasks";
import {
  ALL_TOOLBOX_FEATURE_METAS,
  isToolboxFeatureEnabled,
  TOOLBOX_GROUPS,
  type ToolboxFeatureMeta,
  type ToolboxGroupDescriptor,
  type ToolboxGroupId,
} from "./catalog";

export {
  ALL_TOOLBOX_FEATURE_METAS,
  isToolboxFeatureEnabled,
  TOOLBOX_GROUPS,
  type ToolboxFeatureMeta,
  type ToolboxGroupDescriptor,
  type ToolboxGroupId,
};

export interface ToolboxFeatureDescriptor extends ToolboxFeatureMeta {
  useEntryStatus: (refreshKey?: number) => EntryStatus | null;
}

const ENTRY_STATUS_HOOKS: Record<
  PinnableFeatureId,
  (refreshKey?: number) => EntryStatus | null
> = {
  courses: useScheduleEntryStatus,
  exams: useExamsEntryStatus,
  tasks: useTasksEntryStatus,
  "question-bank": useQuestionBankEntryStatus,
  electricity: useElectricityEntryStatus,
  "library-seat": useLibrarySeatEntryStatus,
  countdown: useCountdownEntryStatus,
};

export const ALL_TOOLBOX_FEATURES: readonly ToolboxFeatureDescriptor[] =
  ALL_TOOLBOX_FEATURE_METAS.map((meta) => ({
    ...meta,
    useEntryStatus: ENTRY_STATUS_HOOKS[meta.id],
  }));

/** 按学校能力开关自动裁剪功能箱条目，避免外校接入时出现无接口空模块。 */
export function resolveEnabledToolboxFeatures(
  capabilities?: Partial<SchoolCapabilities>
): readonly ToolboxFeatureDescriptor[] {
  if (!capabilities) {
    return ALL_TOOLBOX_FEATURES.filter((feature) =>
      isCapabilityEnabled(feature.capability)
    );
  }
  return ALL_TOOLBOX_FEATURES.filter(
    (feature) => capabilities[feature.capability] === true
  );
}

export const TOOLBOX_FEATURES: readonly ToolboxFeatureDescriptor[] =
  resolveEnabledToolboxFeatures();
