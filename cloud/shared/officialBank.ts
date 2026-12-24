export function checkOfficialBank(text: string): { count: number; error: string | null; importText?: string } {
  let rows: unknown[];
  try {
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text.split(/\r?\n/).filter(line => line.trim()).map(line => JSON.parse(line));
    }
    rows = Array.isArray(parsed) ? parsed : parsed?.questions ?? [parsed];
  } catch {
    return { count: 0, error: "请检查 JSON 或每行一道题的格式" };
  }
  if (!Array.isArray(rows) || !rows.length) return { count: 0, error: "题库不能为空" };
  const occurrences = new Map<string, number>();
  for (const [index, raw] of rows.entries()) {
    const fail = (reason: string) => ({ count: rows.length, error: `第 ${index + 1} 题${reason}` });
    const row = raw as Record<string, unknown> | null;
    const stem = row?.q ?? row?.stem;
    if (!row || typeof stem !== "string" || !stem.trim()) return fail("缺少题干");
    const type = String(row.t ?? row.questionType ?? "single");
    const source = String(row.sourceId ?? "").trim();
    const key = type + ":" + (source ? "id:" + source : "stem:" + stem.replace(/\s/g, "").toLowerCase());
    // 保留原题标识，同一标识的后续题目按出现顺序独立更新。
    const occurrence = (occurrences.get(key) ?? 0) + 1;
    occurrences.set(key, occurrence);
    row.officialKey = occurrence === 1 ? key : `repeat:${occurrence}:${key}`;
    const answer = row.a ?? row.answer;
    if (answer == null || !String(answer).trim()) return fail("缺少答案");
    if (["single", "single_choice", "multi", "multiple", "multiple_choice"].includes(type)) {
      const options = row.o ?? row.options;
      if (!Array.isArray(options) || options.length < 2) return fail("选项不足");
      const keys = options.map((o, i) => o?.key ?? String.fromCharCode(65 + i));
      const value = typeof answer === "object" && !Array.isArray(answer)
        ? (answer as {choice?: string}).choice ?? (answer as {choices?: string[]}).choices : answer;
      const choices = Array.isArray(value) ? value : String(value ?? "").toUpperCase().replace(/[,，\s]/g, "").split("");
      if (!choices.length || (type.startsWith("single") && choices.length !== 1) ||
          choices.some(c => !keys.includes(c))) return fail("答案与选项不符");
    }
  }
  return { count: rows.length, error: null, importText: JSON.stringify(rows) };
}
