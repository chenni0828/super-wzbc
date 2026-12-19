import type { PracticePreferences } from "./practicePrefs";
import type { PracticeMode } from "./types";

interface Props {
  prefs: PracticePreferences;
  mode?: PracticeMode;
  onChange: (key: keyof PracticePreferences, value: boolean) => void;
}

const fields = [
  ["instantJudgeSingle", "单选和判断题点选即判", "qb-pref-instant-judge"],
  ["autoNextOnCorrect", "答对自动跳下一题", "qb-pref-auto-next"],
  ["autoNextOnRate", "主观题和背题自评后自动跳题", "qb-pref-auto-next-rate"],
  ["requeueWrongInSession", "今日学习和错题练习中重做错题", "qb-pref-requeue-wrong"],
] as const;

export function PracticePreferenceFields({ prefs, mode, onChange }: Props) {
  return (
    <div className="qb-side-toggles">
      {fields.map(([key, label, testId]) => {
        if (mode === "memorize" && key !== "autoNextOnRate") return null;
        if (key === "requeueWrongInSession" && mode && mode !== "ebbinghaus" && mode !== "wrong") {
          return null;
        }
        return (
          <label className="qb-mini-toggle" key={key}>
            <span>{label}</span>
            <input type="checkbox" className="qb-checkbox" checked={prefs[key]}
              onChange={(event) => onChange(key, event.target.checked)} data-testid={testId} />
          </label>
        );
      })}
    </div>
  );
}
