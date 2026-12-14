import { useCallback, useState } from "react";
import { ChevronLeft, RefreshCw } from "lucide-react";
import {
  FloatingNotice,
  type FloatingNoticeTone,
} from "../../shared/FloatingNotice";
import { parseWeeksExpression } from "./CourseFormModal";
import {
  ScheduleSettingsPanel,
  useScheduleSettings,
} from "./ScheduleSettingsPanel";
import "./ScheduleEditorPage.css";

export { parseWeeksExpression };

interface ScheduleEditorPageProps {
  refreshKey?: number;
  onBack: () => void;
  onOpenAccountCenter?: () => void;
}

export function ScheduleEditorPage({
  refreshKey = 0,
  onBack,
}: ScheduleEditorPageProps) {
  const [feedback, setFeedback] = useState<string | null>(null);
  const [feedbackTone, setFeedbackTone] = useState<FloatingNoticeTone>("info");

  const handleFeedback = useCallback(
    (message: string, tone: FloatingNoticeTone) => {
      setFeedbackTone(tone);
      setFeedback(message);
    },
    []
  );

  const settingsController = useScheduleSettings({
    refreshKey,
    onFeedback: handleFeedback,
  });

  return (
    <div className="schedule-editor">
      <header className="subpage-topbar">
        <button
          type="button"
          className="subpage-topbar__back"
          onClick={onBack}
          data-testid="subpage-back-btn"
        >
          <ChevronLeft size={18} strokeWidth={2} aria-hidden="true" />
          <span>功能</span>
        </button>

        <h1 className="subpage-topbar__title">课表与学期设置</h1>

        <div className="subpage-topbar__right">
          <button
            type="button"
            className="subpage-topbar__action"
            onClick={() => void settingsController.handleSync()}
            disabled={
              settingsController.syncing || settingsController.savingSettings
            }
            data-testid="schedule-sync-btn"
          >
            <RefreshCw size={14} strokeWidth={1.9} aria-hidden="true" />
            <span>{settingsController.syncing ? "同步中" : "同步"}</span>
          </button>
        </div>
      </header>

      <p className="subpage-subtitle">配置学期周次与节次时间</p>

      <FloatingNotice
        message={feedback}
        tone={feedbackTone}
        onClose={() => setFeedback(null)}
      />

      <ScheduleSettingsPanel controller={settingsController} />

      <p className="schedule-footnote">来源：教务系统课表与本地设置</p>
    </div>
  );
}
