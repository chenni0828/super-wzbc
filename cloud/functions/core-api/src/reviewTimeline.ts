import { readFileSync } from "node:fs";
import type { Bundle } from "../../../../packages/sync-core/records.ts";

type Core = {
  memory: WebAssembly.Memory;
  qb_prepare(len: number): number;
  qb_run(): number;
  qb_output(): number;
};
let compiled: WebAssembly.Module | undefined;

// 发布包使用随包构建的共核，源码冒烟使用同一 Cargo 产物。
function engine(): Core {
  const path = import.meta.url.endsWith(".mjs") ? "./review.wasm"
    : "../../../../packages/qb-core/target/wasm32-unknown-unknown/release/superwzbc_qb_core.wasm";
  compiled ??= new WebAssembly.Module(readFileSync(new URL(path, import.meta.url)));
  return new WebAssembly.Instance(compiled).exports as unknown as Core;
}

function run<T>(core: Core, request: unknown): T {
  const bytes = Buffer.from(JSON.stringify(request));
  const ptr = core.qb_prepare(bytes.length);
  new Uint8Array(core.memory.buffer, ptr, bytes.length).set(bytes);
  const len = core.qb_run();
  const result = JSON.parse(Buffer.from(core.memory.buffer, core.qb_output(), len).toString());
  if (!result.Ok) throw new Error("无法计算复习统计");
  return result.Ok;
}

export type Timeline = Record<string, [string, number][]>;
export function reviewTimeline(now: string, source: Bundle[], items: Bundle[], history: Bundle[]): Timeline {
  if (!source.length) return {};
  const banks = source.map(b => ({
    bankId: b.id, bankName: b.name ?? "", targetExamDate: b.targetExamDate,
    wrongAutoResolveStreak: b.wrongAutoResolveStreak ?? 2,
    dailyPlanMode: "custom", dailyNewLimit: 20, examFinishBufferDays: 1,
  }));
  const owners = new Map(items.map(q => [q.id, q.bankId]));
  const active = new Set(banks.map(b => b.bankId));
  const events = history.filter(e => active.has(e.bankId) &&
    (e.eventType === "bank_progress_reset" || e.eventType === "revoke" || owners.get(e.questionId) === e.bankId))
    .map(e => ({
      eventId: e.eventId, deviceId: e.deviceId ?? "local", bankId: e.bankId, questionId: e.questionId,
      eventType: e.eventType === "answer" || e.eventType === "memory_rate" ? "attempt" : e.eventType,
      targetEventId: e.targetEventId, sourceMode: e.sourceMode, rating: e.rating,
      result: e.result, isInSessionRetry: e.isInSessionRetry ?? false, favoriteValue: e.boolValue,
      resetScope: e.boolValue ? "wrong_only" : "all", clientTs: e.occurredAt,
    }));
  const core = engine();
  const states = run<Record<string, Bundle>>(core, { op: "replay", now, banks, events, questions: items });
  const questions = items.map(q => ({ ...q, state: Object.hasOwn(states, String(q.id)) ? states[String(q.id)] : q.state }));
  return run<Timeline>(core, { op: "reviewTimeline", now, banks, events: [], questions });
}
