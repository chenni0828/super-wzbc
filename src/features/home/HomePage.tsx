import { useCallback, useEffect, useMemo, useState } from "react";
import type { ToolboxFeatureId } from "../../app/navigation";
import { isCapabilityEnabled } from "../../platform/schoolConfig";
import type { ViewportMode } from "../../platform/viewport";
import {
  readMemorySnapshot,
  writeMemorySnapshot,
} from "../../shared/snapshotCache";
import {
  ACCOUNT_PROVIDERS,
  createDefaultAccountState,
  listAccountStates,
  type AccountProviderId,
  type AccountState,
} from "../account";
import {
  CountdownMetricCard,
  type CountdownCardStatusReport,
} from "../countdown";
import {
  ElectricityMetricCard,
  type ElectricityCardStatusReport,
} from "../electricity";
import { ExamsMetricCard } from "../exams";
import {
  LibrarySeatMetricCard,
  type LibrarySeatCardStatusReport,
} from "../library-seat";
import {
  QuestionBankMetricCard,
  type QuestionBankCardStatusReport,
} from "../question-bank";
import { ScheduleBoard } from "../schedule";
import { TasksMetricCard, type TasksCardStatusReport } from "../tasks";
import { HomeMetricsDeck } from "./HomeMetricsDeck";
import { HomeUrgentStrip, type HomeUrgentItem } from "./HomeUrgentStrip";
import "./HomePage.css";

interface HomePageProps {
  viewport: ViewportMode;
  dataRevision?: number;
  onOpenToolboxFeature: (
    featureId: ToolboxFeatureId,
    options?: { questionBankId?: string | null }
  ) => void;
  onOpenAccountCenter: () => void;
}

interface CardReportState {
  urgent: { title: string; detail: string } | null;
  hasSeat?: boolean;
}

const EMPTY_REPORT: CardReportState = { urgent: null, hasSeat: false };

const PROVIDER_SHORT_LABELS: Record<AccountProviderId, string> = {
  portal: "智慧门户",
  chaoxing: "学习通",
};

function isSameReport(a: CardReportState, b: CardReportState): boolean {
  return (
    a.hasSeat === b.hasSeat &&
    a.urgent?.title === b.urgent?.title &&
    a.urgent?.detail === b.urgent?.detail
  );
}

export function HomePage({
  viewport,
  dataRevision = 0,
  onOpenToolboxFeature,
  onOpenAccountCenter,
}: HomePageProps) {
  const [electricityReport, setElectricityReport] =
    useState<CardReportState>(EMPTY_REPORT);
  const [tasksReport, setTasksReport] = useState<CardReportState>(EMPTY_REPORT);
  const [seatReport, setSeatReport] = useState<CardReportState>(EMPTY_REPORT);
  const [hasQuestionBanks, setHasQuestionBanks] = useState(false);
  const [hasCountdowns, setHasCountdowns] = useState(false);
  const [expiredProviders, setExpiredProviders] = useState<string[]>([]);

  const handleElectricityStatus = useCallback(
    (next: ElectricityCardStatusReport) => {
      const normalized: CardReportState = { urgent: next.urgent };
      setElectricityReport((prev) =>
        isSameReport(prev, normalized) ? prev : normalized
      );
    },
    []
  );

  const handleTasksStatus = useCallback((next: TasksCardStatusReport) => {
    const normalized: CardReportState = { urgent: next.urgent };
    setTasksReport((prev) =>
      isSameReport(prev, normalized) ? prev : normalized
    );
  }, []);

  const handleSeatStatus = useCallback((next: LibrarySeatCardStatusReport) => {
    const normalized: CardReportState = {
      urgent: next.urgent,
      hasSeat: next.hasSeat,
    };
    setSeatReport((prev) =>
      isSameReport(prev, normalized) ? prev : normalized
    );
  }, []);

  const handleQuestionBankStatus = useCallback(
    (next: QuestionBankCardStatusReport) => {
      setHasQuestionBanks((prev) =>
        prev === next.hasBanks ? prev : next.hasBanks
      );
    },
    []
  );

  const handleCountdownStatus = useCallback(
    (next: CountdownCardStatusReport) => {
      setHasCountdowns((prev) =>
        prev === next.hasCountdowns ? prev : next.hasCountdowns
      );
    },
    []
  );

  useEffect(() => {
    const extractExpiredLabels = (
      map: Record<AccountProviderId, AccountState>
    ): string[] =>
      ACCOUNT_PROVIDERS.filter((p) => map[p.id]?.status === "expired").map(
        (p) => PROVIDER_SHORT_LABELS[p.id] ?? p.name
      );

    const cached = readMemorySnapshot<Record<AccountProviderId, AccountState>>(
      "account.statesMap",
      dataRevision
    );
    if (cached) {
      setExpiredProviders(extractExpiredLabels(cached));
      return;
    }

    let active = true;
    void listAccountStates()
      .then((res) => {
        if (!active || !res.ok || !res.data) return;
        const map: Record<AccountProviderId, AccountState> = {
          portal: createDefaultAccountState("portal"),
          chaoxing: createDefaultAccountState("chaoxing"),
        };
        for (const item of res.data) {
          map[item.providerId] = item;
        }
        writeMemorySnapshot("account.statesMap", map, dataRevision);
        setExpiredProviders(extractExpiredLabels(map));
      })
      .catch(() => {
        // 首页静默检测账号失效态，不阻塞首屏
      });

    return () => {
      active = false;
    };
  }, [dataRevision]);

  const urgentItems = useMemo<HomeUrgentItem[]>(() => {
    const list: HomeUrgentItem[] = [];
    if (seatReport.urgent) {
      list.push({
        id: "urgent-library-seat",
        kind: "library-seat",
        priority: 1,
        title: seatReport.urgent.title,
        detail: seatReport.urgent.detail,
        onAction: () => onOpenToolboxFeature("library-seat"),
      });
    }
    if (electricityReport.urgent) {
      list.push({
        id: "urgent-electricity",
        kind: "electricity",
        priority: 2,
        title: electricityReport.urgent.title,
        detail: electricityReport.urgent.detail,
        onAction: () => onOpenToolboxFeature("electricity"),
      });
    }
    if (tasksReport.urgent) {
      list.push({
        id: "urgent-tasks",
        kind: "tasks",
        priority: 3,
        title: tasksReport.urgent.title,
        detail: tasksReport.urgent.detail,
        onAction: () => onOpenToolboxFeature("tasks"),
      });
    }
    if (expiredProviders.length > 0) {
      list.push({
        id: "urgent-account",
        kind: "account",
        priority: 4,
        title: `${expiredProviders.join("、")}登录已失效`,
        detail: "前往个人中心重新授权",
        onAction: onOpenAccountCenter,
      });
    }
    return list.sort((a, b) => a.priority - b.priority);
  }, [
    seatReport.urgent,
    electricityReport.urgent,
    tasksReport.urgent,
    expiredProviders,
    onOpenToolboxFeature,
    onOpenAccountCenter,
  ]);

  const showElectricity = isCapabilityEnabled("electricity");
  const showTasks = isCapabilityEnabled("tasks");
  const showLibrarySeat = isCapabilityEnabled("librarySeat");
  const showExams = isCapabilityEnabled("exams");
  const showQuestionBank = isCapabilityEnabled("questionBank");
  const showCountdown = isCapabilityEnabled("countdown");

  const hasSeatCard = showLibrarySeat && Boolean(seatReport.hasSeat);
  const metricCardCount =
    (showElectricity ? 1 : 0) +
    (showTasks ? 1 : 0) +
    (showExams ? 1 : 0) +
    (hasSeatCard ? 1 : 0) +
    (showQuestionBank && hasQuestionBanks ? 1 : 0) +
    (showCountdown && hasCountdowns ? 1 : 0);

  return (
    <div className="home-page">
      <HomeUrgentStrip items={urgentItems} />

      <div className="home-layout">
        {isCapabilityEnabled("schedule") && (
        <div className="home-layout__schedule">
          <ScheduleBoard
            viewport={viewport}
            refreshKey={dataRevision}
            onOpenAccountCenter={onOpenAccountCenter}
            onOpenScheduleEditor={() => onOpenToolboxFeature("schedule-editor")}
          />
        </div>
        )}

        <aside className="home-layout__aside" aria-label="校园状态概览">
          <HomeMetricsDeck cardCount={Math.max(1, metricCardCount)}>
            {showElectricity && (
              <ElectricityMetricCard
                refreshKey={dataRevision}
                onOpenDetail={() => onOpenToolboxFeature("electricity")}
                onStatusChange={handleElectricityStatus}
              />
            )}
            {showTasks && (
              <TasksMetricCard
                refreshKey={dataRevision}
                onOpenDetail={() => onOpenToolboxFeature("tasks")}
                onStatusChange={handleTasksStatus}
              />
            )}
            {showLibrarySeat && (
              <LibrarySeatMetricCard
                refreshKey={dataRevision}
                onOpenDetail={() => onOpenToolboxFeature("library-seat")}
                onStatusChange={handleSeatStatus}
              />
            )}
            {showExams && (
              <ExamsMetricCard
                refreshKey={dataRevision}
                onOpenDetail={() => onOpenToolboxFeature("exams")}
              />
            )}
            {showQuestionBank && (
              <QuestionBankMetricCard
                refreshKey={dataRevision}
                onOpenDetail={(primaryBankId) =>
                  onOpenToolboxFeature("question-bank", {
                    questionBankId: primaryBankId ?? null,
                  })
                }
                onStatusChange={handleQuestionBankStatus}
              />
            )}
            {showCountdown && (
              <CountdownMetricCard
                refreshKey={dataRevision}
                onOpenDetail={() => onOpenToolboxFeature("countdown")}
                onStatusChange={handleCountdownStatus}
              />
            )}
          </HomeMetricsDeck>
        </aside>
      </div>
    </div>
  );
}
