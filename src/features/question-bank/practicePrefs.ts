export interface PracticePreferences {
  /** 单选与判断题点击选项后立即判分（无需额外点提交） */
  instantJudgeSingle: boolean;
  /** 答对后短暂停留（450ms）自动跳到下一题；答错自动停留展解析 */
  autoNextOnCorrect: boolean;
  /** 主观题与背题模式下，点击 4 档记忆自评后自动跳到下一题（Anki 单步闭环） */
  autoNextOnRate: boolean;
  /** 艾宾浩斯 / 错题模式下，答错或选「忘了」自动插入本轮后续再考一次 */
  requeueWrongInSession: boolean;
}

const STORAGE_KEY = "superwzbc.qb.practicePrefs";

export const DEFAULT_PRACTICE_PREFS: PracticePreferences = {
  instantJudgeSingle: true,
  autoNextOnCorrect: true,
  autoNextOnRate: true,
  requeueWrongInSession: true,
};

export function readPracticePreferences(): PracticePreferences {
  if (typeof window === "undefined") {
    return { ...DEFAULT_PRACTICE_PREFS };
  }
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_PRACTICE_PREFS };
    const parsed = JSON.parse(raw) as Partial<PracticePreferences>;
    return {
      instantJudgeSingle:
        typeof parsed.instantJudgeSingle === "boolean"
          ? parsed.instantJudgeSingle
          : DEFAULT_PRACTICE_PREFS.instantJudgeSingle,
      autoNextOnCorrect:
        typeof parsed.autoNextOnCorrect === "boolean"
          ? parsed.autoNextOnCorrect
          : DEFAULT_PRACTICE_PREFS.autoNextOnCorrect,
      autoNextOnRate:
        typeof parsed.autoNextOnRate === "boolean"
          ? parsed.autoNextOnRate
          : DEFAULT_PRACTICE_PREFS.autoNextOnRate,
      requeueWrongInSession:
        typeof parsed.requeueWrongInSession === "boolean"
          ? parsed.requeueWrongInSession
          : DEFAULT_PRACTICE_PREFS.requeueWrongInSession,
    };
  } catch {
    return { ...DEFAULT_PRACTICE_PREFS };
  }
}

export function writePracticePreferences(prefs: PracticePreferences): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // 隐私模式或受限环境静默忽略
  }
}
