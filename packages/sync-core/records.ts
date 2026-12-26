import recordKeys from "./recordKeys.json";

export type Bundle = Record<string, unknown>;
export type RecordIndex = Record<string, Record<string, string>>;
export type Changes = {
  upsert: Record<string, Bundle[]>;
  remove: Record<string, string[]>;
  values: Bundle;
  clear: string[];
};

export const keys: Record<string, string[]> = recordKeys;
export const campusSections = ["schedule", "exams", "tasks", "electricitySummary", "librarySeatSummary"];

export function isObject(value: unknown): value is Bundle {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

// 组合主键按字段顺序编码，避免学期、来源、课程编号中包含分隔符时相互覆盖。
export function recordKey(path: string, row: Bundle): string {
  const source = path === "examSessions" && isObject(row.summary) ? row.summary : row;
  return JSON.stringify(keys[path].map(key => {
    const id = source[key];
    if (typeof id !== "string" || (!id && key !== "examTypeId")) throw new Error("记录缺少主键 " + path + "." + key);
    return id;
  }));
}

export function section(bundle: Bundle, path: string): unknown {
  const [parent, child] = path.split(".");
  const item = bundle[parent];
  return child ? (isObject(item) ? item[child] : undefined) : item;
}

export function canonical(value: unknown): string {
  return JSON.stringify(value, (_, item: unknown) => isObject(item)
    ? Object.fromEntries(Object.keys(item).sort().map(k => [k, item[k]]))
    : item);
}

export function hasChanges(changes: Changes): boolean {
  return changes.clear.length > 0 || [changes.upsert, changes.remove, changes.values]
    .some(part => Object.keys(part).length > 0);
}

// 仅依据已确认的本机记录生成删除项。未同步的类别和当前设备不支持的字段不参与比较。
export async function diffRecords(
  bundle: Bundle,
  previous: RecordIndex,
  hash: (record: unknown) => Promise<string>,
  clear: string[] = [],
  skip: ReadonlySet<string> = new Set()
): Promise<{ index: RecordIndex; changes: Changes }> {
  const index: RecordIndex = { ...previous };
  const changes: Changes = { upsert: {}, remove: {}, values: {}, clear };
  for (const [path, fields] of Object.entries(keys)) {
    if (clear.includes(path.split(".")[0]) || (path === "bankExamLinks" && clear.includes("exams"))) {
      delete index[path];
      continue;
    }
    if (clear.length) continue;
    const value = section(bundle, path);
    if (value == null || skip.has(path)) continue;
    if (bundle.questionBankIncluded === false && fields.length && !path.includes(".") && path !== "countdowns") continue;
    const prior = previous[path] ?? {};
    const next: Record<string, string> = {};
    if (!fields.length) {
      const digest = await hash(value);
      if (prior["[]"] !== digest) changes.values[path] = value;
      next["[]"] = digest;
    } else {
      if (!Array.isArray(value)) throw new Error("无效的同步列表 " + path);
      for (let start = 0; start < value.length; start += 128) {
        const rows = value.slice(start, start + 128);
        const hashes = await Promise.all(rows.map(row => {
          if (path === "learningEvents") return hash(row.eventId);
          if (path === "countdowns" && row.sourceExamRef === null) {
            const { sourceExamRef: _empty, ...rest } = row;
            return hash(rest);
          }
          return hash(row);
        }));
        rows.forEach((row, pos) => {
          const key = recordKey(path, row);
          if (next[key]) throw new Error("记录编号重复 " + path);
          next[key] = hashes[pos];
          if (prior[key] !== hashes[pos]) (changes.upsert[path] ??= []).push(row);
        });
      }
      const removed = Object.keys(prior).filter(id => !next[id]);
      if (removed.length) changes.remove[path] = removed;
    }
    index[path] = next;
  }
  return { index, changes };
}
