import { useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  Copy,
  FileDown,
  Trash2,
  X,
} from "lucide-react";
import { useViewportMode } from "../../platform/viewport";
import {
  FloatingNotice,
  type FloatingNoticeAction,
  type FloatingNoticeTone,
} from "../../shared/FloatingNotice";
import { ModalSheet } from "../../shared/ModalSheet";
import {
  clearAllLocalData,
  clearFrontendLocalStorage,
  copyTextToClipboard,
  exportDiagnosticLogs,
} from "./api";
import "./system.css";

export interface SystemNoticePayload {
  message: string;
  tone: FloatingNoticeTone;
  actions?: FloatingNoticeAction[];
}

interface DataAndLogsSectionCardProps {
  onLocalDataCleared?: () => void;
  /** 可选由宿主页面统一承接顶部悬浮通知，避免同一页面多处浮层重叠 */
  onNotify?: (notice: SystemNoticePayload | null) => void;
}

export function DataAndLogsSectionCard({
  onLocalDataCleared,
  onNotify,
}: DataAndLogsSectionCardProps) {
  const viewport = useViewportMode();
  const [exporting, setExporting] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [confirmClearOpen, setConfirmClearOpen] = useState(false);
  const [includeQuestionBanks, setIncludeQuestionBanks] = useState(false);
  const [lastExportContent, setLastExportContent] = useState<string | null>(
    null
  );
  const [feedback, setFeedback] = useState<string | null>(null);
  const [feedbackTone, setFeedbackTone] = useState<FloatingNoticeTone>("info");

  const mountedRef = useRef(true);
  const onNotifyRef = useRef(onNotify);
  onNotifyRef.current = onNotify;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const emitNotice = (
    message: string,
    tone: FloatingNoticeTone,
    actions?: FloatingNoticeAction[]
  ) => {
    if (onNotifyRef.current) {
      onNotifyRef.current({ message, tone, actions });
    } else {
      setFeedbackTone(tone);
      setFeedback(message);
    }
  };

  const handleCopyContent = async (content: string) => {
    const copied = await copyTextToClipboard(content);
    if (!mountedRef.current) return;
    emitNotice(
      copied
        ? "已将脱敏诊断日志复制到剪贴板"
        : "复制失败，请手动打开导出的日志文件",
      copied ? "info" : "error"
    );
  };

  const handleCopyLastLog = async () => {
    if (!lastExportContent) return;
    await handleCopyContent(lastExportContent);
  };

  const handleExportLogs = async () => {
    if (exporting || clearing) return;
    setExporting(true);
    try {
      const res = await exportDiagnosticLogs({ shareOnMobile: true });
      if (!mountedRef.current) return;
      if (res.ok && res.data) {
        const exportedContent = res.data.content;
        setLastExportContent(exportedContent);
        emitNotice(
          res.message || `已导出脱敏日志（${res.data.fileName}）`,
          "info",
          [
            {
              label: "复制日志",
              onClick: () => void handleCopyContent(exportedContent),
            },
          ]
        );
      } else {
        emitNotice(res.message || "导出诊断日志失败", "error");
      }
    } finally {
      if (mountedRef.current) {
        setExporting(false);
      }
    }
  };

  const handleConfirmClear = async () => {
    if (clearing) return;
    setClearing(true);
    try {
      const res = await clearAllLocalData({
        includeLogs: true,
        includeQuestionBanks,
      });
      if (!mountedRef.current) return;
      if (res.ok) {
        const frontendClear = clearFrontendLocalStorage(true);
        setLastExportContent(null);
        setConfirmClearOpen(false);
        setIncludeQuestionBanks(false);
        onLocalDataCleared?.();
        if (!frontendClear.ok) {
          emitNotice(
            "后端数据已清除，但部分浏览器缓存清理失败，请手动清除站点数据后重试",
            "error"
          );
        } else {
          emitNotice(res.message || "已清除全部本地数据", "info");
        }
      } else {
        setConfirmClearOpen(false);
        emitNotice(res.message || "清除本地数据失败", "error");
      }
    } finally {
      if (mountedRef.current) {
        setClearing(false);
      }
    }
  };

  const noticeActions: FloatingNoticeAction[] | undefined =
    feedbackTone === "info" && lastExportContent
      ? [{ label: "复制日志", onClick: () => void handleCopyLastLog() }]
      : undefined;

  return (
    <div className="system-card" data-testid="system-data-logs-card">
      <div className="system-card__head">
        <h3 className="system-card__title">数据与诊断</h3>
        <p className="system-card__desc">
          导出脱敏日志辅助排障，或一键清空设备上的全部本地缓存与登录数据
        </p>
      </div>

      <div className="system-card__rows">
        <div className="system-row">
          <div className="system-row__info">
            <span className="system-row__title">导出诊断日志</span>
            <span className="system-row__desc">
              自动隐藏 Cookie、令牌与学号等敏感信息；桌面端保存至下载目录，移动端调起系统分享
            </span>
          </div>
          <div className="system-row__actions">
            {lastExportContent && (
              <button
                type="button"
                className="btn-ghost system-btn"
                data-testid="system-copy-logs-btn"
                disabled={exporting || clearing}
                onClick={() => void handleCopyLastLog()}
              >
                <Copy size={14} strokeWidth={1.9} aria-hidden="true" />
                <span>复制</span>
              </button>
            )}
            <button
              type="button"
              className="btn-secondary system-btn"
              data-testid="system-export-logs-btn"
              disabled={exporting || clearing}
              onClick={() => void handleExportLogs()}
            >
              <FileDown size={15} strokeWidth={1.9} aria-hidden="true" />
              <span>{exporting ? "导出中..." : "导出日志"}</span>
            </button>
          </div>
        </div>

        <div className="system-row">
          <div className="system-row__info">
            <span className="system-row__title">清除本地所有数据</span>
            <span className="system-row__desc">
              退出全部账号并清空课表、考试、电费、座位、任务、个人倒计时、内置网页登录态与日志（默认保留外观主题与本地题库）
            </span>
          </div>
          <div className="system-row__actions">
            <button
              type="button"
              className="system-btn system-btn--danger"
              data-testid="system-clear-data-btn"
              disabled={clearing || exporting}
              onClick={() => {
                setIncludeQuestionBanks(false);
                setConfirmClearOpen(true);
              }}
            >
              <Trash2 size={15} strokeWidth={1.9} aria-hidden="true" />
              <span>清除数据</span>
            </button>
          </div>
        </div>
      </div>

      {!onNotify && (
        <FloatingNotice
          message={feedback}
          tone={feedbackTone}
          actions={noticeActions}
          onClose={() => setFeedback(null)}
        />
      )}

      <ModalSheet
        open={confirmClearOpen}
        onClose={() => {
          if (!clearing) setConfirmClearOpen(false);
        }}
        disableDismiss={clearing}
        labelledBy="system-clear-data-title"
        panelTestId="system-clear-data-modal"
        variant={viewport === "mobile" ? "sheet" : "dialog"}
      >
        <div className="shared-modal__head">
          <div className="shared-modal__head-text">
            <h2 id="system-clear-data-title" className="shared-modal__title">
              清除本地所有数据
            </h2>
            <p className="shared-modal__subtitle">
              此操作不可撤销，清除后需要重新授权智慧门户与学习通。
            </p>
          </div>
          <button
            type="button"
            className="shared-modal__close"
            disabled={clearing}
            onClick={() => setConfirmClearOpen(false)}
            aria-label="关闭确认弹窗"
          >
            <X size={18} strokeWidth={1.9} aria-hidden="true" />
          </button>
        </div>

        <div className="shared-modal__scroll">
          <ul className="system-clear-list">
            <li>智慧门户与学习通的本地加密会话 Cookie 与内置网页登录态</li>
            <li>课表设置、教务同步课表、手工编辑的本地课程、考试安排与个人倒计时</li>
            <li>宿舍电费缓存与提醒偏好、图书馆座位缓存与半自动监控</li>
            <li>学习通任务缓存、忽略规则、更新包缓存与本地诊断日志</li>
          </ul>
          <p className="system-clear-note">
            当前外观主题偏好与本地题库学习资产将默认保留，避免重置账号缓存时误删个人题库。
          </p>
          <label className="system-clear-optin">
            <input
              type="checkbox"
              className="system-clear-optin__checkbox"
              checked={includeQuestionBanks}
              disabled={clearing}
              onChange={(e) => setIncludeQuestionBanks(e.target.checked)}
              data-testid="system-clear-include-qb-checkbox"
            />
            <span>同时清空本地题库、错题本与刷题进度（不可恢复）</span>
          </label>
        </div>

        <div className="system-modal-actions">
          <button
            type="button"
            className="btn-secondary"
            disabled={clearing}
            onClick={() => setConfirmClearOpen(false)}
          >
            取消
          </button>
          <button
            type="button"
            className="system-btn system-btn--danger"
            data-testid="system-clear-data-confirm-btn"
            disabled={clearing}
            onClick={() => void handleConfirmClear()}
          >
            <AlertTriangle size={15} strokeWidth={1.9} aria-hidden="true" />
            <span>{clearing ? "清除中..." : "确认清除"}</span>
          </button>
        </div>
      </ModalSheet>
    </div>
  );
}
