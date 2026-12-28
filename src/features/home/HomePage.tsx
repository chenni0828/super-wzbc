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
  formatSubServiceShortName,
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
import { ExamsMetricCard, type ExamsCardStatusReport } from "../exams";
import {
  LibrarySeatMetricCard,
  type LibrarySeatCardStatusReport,
} from "../library-seat";
import {
  QuestionBankMetricCard,
  type QuestionBankCardStatusReport,
} from "../question-bank";
import { ScheduleBoard, useNextTermPreviewCount } from "../schedule";
import { TasksMetricCard, type TasksCardStatusReport } from "../tasks";
import {
  resolveMetricCardRank,
  type MetricCardUrgency,
} from "../../shared/metricCardPriority";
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
  urgency: MetricCardUrgency;
}

const EMPTY_REPORT: CardReportState = {
  urgent: null,
  hasSeat: false,
  urgency: "empty",
};

interface ExamReportState {
  urgency: MetricCardUrgency;
  daysUntilNextExam: number | null;
}

const EMPTY_EXAM_REPORT: ExamReportState = {
  urgency: "empty",
  daysUntilNextExam: null,
};

type HomeMetricCardId =
  | "electricity"
  | "tasks"
  | "library-seat"
  | "exams"
  | "question-bank"
  | "countdown";

const HOME_METRIC_CARD_ORDER: readonly HomeMetricCardId[] = [
  "electricity",
  "tasks",
  "library-seat",
  "exams",
  "question-bank",
  "countdown",
];

const PROVIDER_SHORT_LABELS: Record<AccountProviderId, string> = {
  portal: "智慧门户",
  chaoxing: "学习通",
};

function isSameReport(a: CardReportState, b: CardReportState): boolean {
  return (
    a.hasSeat === b.hasSeat &&
    a.urgency === b.urgency &&
    a.urgent?.title === b.urgent?.title &&
    a.urgent?.detail === b.urgent?.detail
  );
}

function extractExpiredLabels(
  map: Record<AccountProviderId, AccountState>
): string[] {
  const labels: string[] = [];
  for (const provider of ACCOUNT_PROVIDERS) {
    const state = map[provider.id];
    if (!state) continue;
    if (state.status === "expired") {
      labels.push(PROVIDER_SHORT_LABELS[provider.id] ?? provider.name);
      continue;
    }
    if (state.status !== "authenticated") continue;
    for (const sub of state.subSessions ?? []) {
      if (sub.status !== "expired") continue;
      const short = formatSubServiceShortName(sub.serviceId, sub.label);
      if (short && !labels.includes(short)) {
        labels.push(short);
      }
    }
  }
  return labels;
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
  const [examsReport, setExamsReport] = useState<ExamReportState>(
    EMPTY_EXAM_REPORT
  );
  const [questionBankReport, setQuestionBankReport] = useState<{
    hasBanks: boolean;
    urgency: MetricCardUrgency;
  }>({ hasBanks: false, urgency: "empty" });
  const [countdownReport, setCountdownReport] = useState<{
    hasCountdowns: boolean;
    urgency: MetricCardUrgency;
  }>({ hasCountdowns: false, urgency: "empty" });
  const [expiredProviders, setExpiredProviders] = useState<string[]>([]);
  const nextTermPreviewCount = useNextTermPreviewCount(dataRevision);

  const handleElectricityStatus = useCallback(
    (next: ElectricityCardStatusReport) => {
      const normalized: CardReportState = {
        urgent: next.urgent,
        urgency: next.urgency,
      };
      setElectricityReport((prev) =>
        isSameReport(prev, normalized) ? prev : normalized
      );
    },
    []
  );

  const handleTasksStatus = useCallback((next: TasksCardStatusReport) => {
    const normalized: CardReportState = {
      urgent: next.urgent,
      urgency: next.urgency,
    };
    setTasksReport((prev) =>
      isSameReport(prev, normalized) ? prev : normalized
    );
  }, []);

  const handleSeatStatus = useCallback((next: LibrarySeatCardStatusReport) => {
    const normalized: CardReportState = {
      urgent: next.urgent,
      hasSeat: next.hasSeat,
      urgency: next.urgency,
    };
    setSeatReport((prev) =>
      isSameReport(prev, normalized) ? prev : normalized
    );
  }, []);

  const handleExamsStatus = useCallback((next: ExamsCardStatusReport) => {
    setExamsReport((prev) =>
      prev.urgency === next.urgency &&
      prev.daysUntilNextExam === next.daysUntilNextExam
        ? prev
        : {
            urgency: next.urgency,
            daysUntilNextExam: next.daysUntilNextExam,
          }
    );
  }, []);

  const handleQuestionBankStatus = useCallback(
    (next: QuestionBankCardStatusReport) => {
      setQuestionBankReport((prev) =>
        prev.hasBanks === next.hasBanks && prev.urgency === next.urgency
          ? prev
          : { hasBanks: next.hasBanks, urgency: next.urgency }
      );
    },
    []
  );

  const handleCountdownStatus = useCallback(
    (next: CountdownCardStatusReport) => {
      setCountdownReport((prev) =>
        prev.hasCountdowns === next.hasCountdowns &&
        prev.urgency === next.urgency
          ? prev
          : { hasCountdowns: next.hasCountdowns, urgency: next.urgency }
      );
    },
    []
  );

  useEffect(() => {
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
  const hasQuestionBankCard = showQuestionBank && questionBankReport.hasBanks;
  const hasCountdownCard = showCountdown && countdownReport.hasCountdowns;

  const cardUrgency: Record<HomeMetricCardId, MetricCardUrgency> = {
    electricity: electricityReport.urgency,
    tasks: tasksReport.urgency,
    "library-seat": seatReport.urgency,
    exams: examsReport.urgency,
    "question-bank": questionBankReport.urgency,
    countdown: countdownReport.urgency,
  };

  const visibleCardIds: HomeMetricCardId[] = [];
  if (showElectricity) visibleCardIds.push("electricity");
  if (showTasks) visibleCardIds.push("tasks");
  if (hasSeatCard) visibleCardIds.push("library-seat");
  if (showExams) visibleCardIds.push("exams");
  if (hasQuestionBankCard) visibleCardIds.push("question-bank");
  if (hasCountdownCard) visibleCardIds.push("countdown");

  const sortedCardIds = [...visibleCardIds].sort((a, b) => {
    const rankA = resolveMetricCardRank(
      cardUrgency[a],
      a === "exams" ? examsReport.daysUntilNextExam : null
    );
    const rankB = resolveMetricCardRank(
      cardUrgency[b],
      b === "exams" ? examsReport.daysUntilNextExam : null
    );
    return (
      rankA - rankB ||
      HOME_METRIC_CARD_ORDER.indexOf(a) - HOME_METRIC_CARD_ORDER.indexOf(b)
    );
  });

  const metricCardCount = visibleCardIds.length;

  return (
    <div className="home-page">
      <HomeUrgentStrip items={urgentItems} />

      <div className="home-layout">
        {isCapabilityEnabled("schedule") && (
        <div className="home-layout__schedule">
          <ScheduleBoard
            viewport={viewport}
            refreshKey={dataRevision}
            nextTermPreviewCount={nextTermPreviewCount}
            onOpenAccountCenter={onOpenAccountCenter}
            onOpenScheduleEditor={() => onOpenToolboxFeature("schedule-editor")}
            onOpenNextTermPreview={() =>
              onOpenToolboxFeature("schedule-preview")
            }
          />
        </div>
        )}

        <aside className="home-layout__aside" aria-label="校园状态概览">
          <HomeMetricsDeck cardCount={Math.max(1, metricCardCount)}>
            {sortedCardIds.map((cardId) => {
              switch (cardId) {
                case "electricity":
                  return (
                    <ElectricityMetricCard
                      key={cardId}
                      refreshKey={dataRevision}
                      onOpenDetail={() => onOpenToolboxFeature("electricity")}
                      onStatusChange={handleElectricityStatus}
                    />
                  );
                case "tasks":
                  return (
                    <TasksMetricCard
                      key={cardId}
                      refreshKey={dataRevision}
                      onOpenDetail={() => onOpenToolboxFeature("tasks")}
                      onStatusChange={handleTasksStatus}
                    />
                  );
                case "library-seat":
                  return (
                    <LibrarySeatMetricCard
                      key={cardId}
                      refreshKey={dataRevision}
                      onOpenDetail={() => onOpenToolboxFeature("library-seat")}
                      onStatusChange={handleSeatStatus}
                    />
                  );
                case "exams":
                  return (
                    <ExamsMetricCard
                      key={cardId}
                      refreshKey={dataRevision}
                      onOpenDetail={() => onOpenToolboxFeature("exams")}
                      onStatusChange={handleExamsStatus}
                    />
                  );
                case "question-bank":
                  return (
                    <QuestionBankMetricCard
                      key={cardId}
                      refreshKey={dataRevision}
                      onOpenDetail={(primaryBankId) =>
                        onOpenToolboxFeature("question-bank", {
                          questionBankId: primaryBankId ?? null,
                        })
                      }
                      onStatusChange={handleQuestionBankStatus}
                    />
                  );
                case "countdown":
                  return (
                    <CountdownMetricCard
                      key={cardId}
                      refreshKey={dataRevision}
                      onOpenDetail={() => onOpenToolboxFeature("countdown")}
                      onStatusChange={handleCountdownStatus}
                    />
                  );
                default:
                  return null;
              }
            })}
          </HomeMetricsDeck>
        </aside>
      </div>
    </div>
  );
}
