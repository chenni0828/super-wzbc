import type { CloudStatusOverview, CloudSyncPlan } from "./api";

export function hasUploadContent(plan: CloudSyncPlan): boolean {
  return plan.banks + plan.questions + plan.learningEvents + plan.countdowns + plan.otherRecords > 0;
}

export function describeUpload(plan: CloudSyncPlan): string {
  return [
    plan.banks && `${plan.banks} 个题库（${plan.questions} 道题）`,
    plan.learningEvents && `${plan.learningEvents} 条学习记录`,
    plan.countdowns && `${plan.countdowns} 个倒计时`,
    plan.otherRecords && `${plan.otherRecords} 项其他数据`,
  ].filter(Boolean).join("、");
}

/** 仅学习记录有变化时优先用进度额度，混合改动默认一次普通同步完成。 */
export function chooseSyncLane(status: CloudStatusOverview) {
  const { quota, syncPlan: plan, syncPreferences: prefs } = status;
  const initial = !status.backups.length;
  const blocked = quota?.writePaused || quota?.globalLevel === "block";
  const ordinaryLimited = quota?.globalLevel === "throttle" ||
    (!initial && quota?.fullLimit != null && quota.fullUsed >= quota.fullLimit);
  const progressLimited = quota?.progressLimit != null && quota.progressUsed >= quota.progressLimit;
  const progress = !initial && prefs.questionBank && plan && plan.eligibleProgress > 0 &&
    !progressLimited && (plan.progressOnly || ordinaryLimited);
  const partial = Boolean(progress && plan && (!plan.progressOnly || plan.eligibleProgress > 500));
  return {
    lane: progress ? "progress_events" as const : "full_backup" as const,
    partial,
    blocked: Boolean(blocked || (ordinaryLimited && !progress)),
    progressLimited,
  };
}
