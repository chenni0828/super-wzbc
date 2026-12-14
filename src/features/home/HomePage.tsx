import { useCallback, useEffect, useMemo, useState } from "react";
import type { ToolboxFeatureId } from "../../app/navigation";
import type { ViewportMode } from "../../platform/viewport";
import {
  readMemorySnapshot,
  writeMemorySnapshot,
} from "../../shared/snapshotCache";
import { formatRelativeSyncTime } from "../../shared/time";
import { useLiveClock } from "../../shared/useLiveClock";
import {
  ACCOUNT_PROVIDERS,
  createDefaultAccountState,
  listAccountStates,
  type AccountProviderId,
  type AccountState,
} from "../account";
import {
  ElectricityMetricCard,
  type ElectricityCardStatusReport,
} from "../electricity";
import {
  LibrarySeatMetricCard,
  type LibrarySeatCardStatusReport,
} from "../library-seat";
import { ScheduleBoard } from "../schedule";
import { TasksMetricCard, type TasksCardStatusReport } from "../tasks";
import { HomeUrgentStrip, type HomeUrgentItem } from "./HomeUrgentStrip";
import "./HomePage.css";

interface HomePageProps {
  viewport: ViewportMode;
  dataRevision?: number;
  onOpenToolboxFeature: (featureId: ToolboxFeatureId) => void;
  onOpenAccountCenter: () => void;
}

interface CardReportState {
  urgent: { title: string; detail: string } | null;
  lastSyncedAt: string | null;
}

const EMPTY_REPORT: CardReportState = { urgent: null, lastSyncedAt: null };

const PROVIDER_SHORT_LABELS: Record<AccountProviderId, string> = {
  portal: "智慧门户",
  chaoxing: "学习通",
};

function isSameReport(a: CardReportState, b: CardReportState): boolean {
  return (
    a.lastSyncedAt === b.lastSyncedAt &&
    a.urgent?.title === b.urgent?.title &&
    a.urgent?.detail === b.urgent?.detail
  );
}

function pickLatestIsoTimestamp(
  timestamps: readonly (string | null | undefined)[]
): string | null {
  let bestIso: string | null = null;
  let bestMs = Number.NEGATIVE_INFINITY;
  for (const raw of timestamps) {
    if (!raw) continue;
    const ms = Date.parse(raw);
    if (Number.isFinite(ms) && ms > bestMs) {
      bestMs = ms;
      bestIso = raw;
    }
  }
  return bestIso;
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
  const [expiredProviders, setExpiredProviders] = useState<string[]>([]);

  const handleElectricityStatus = useCallback(
    (next: ElectricityCardStatusReport) => {
      setElectricityReport((prev) => (isSameReport(prev, next) ? prev : next));
    },
    []
  );

  const handleTasksStatus = useCallback((next: TasksCardStatusReport) => {
    setTasksReport((prev) => (isSameReport(prev, next) ? prev : next));
  }, []);

  const handleSeatStatus = useCallback((next: LibrarySeatCardStatusReport) => {
    setSeatReport((prev) => (isSameReport(prev, next) ? prev : next));
  }, []);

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
        detail: "前往个人中心重新授权以恢复数据同步",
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

  const latestMetricSyncedAt = useMemo(
    () =>
      pickLatestIsoTimestamp([
        electricityReport.lastSyncedAt,
        tasksReport.lastSyncedAt,
        seatReport.lastSyncedAt,
      ]),
    [
      electricityReport.lastSyncedAt,
      tasksReport.lastSyncedAt,
      seatReport.lastSyncedAt,
    ]
  );

  const syncClockMs = useLiveClock({
    intervalMs: 60_000,
    enabled: latestMetricSyncedAt !== null,
  });
  const latestSyncRelative = formatRelativeSyncTime(
    latestMetricSyncedAt,
    syncClockMs
  );

  return (
    <div className="home-page">
      <HomeUrgentStrip items={urgentItems} />

      <div className="home-layout">
        <div className="home-layout__schedule">
          <ScheduleBoard
            viewport={viewport}
            refreshKey={dataRevision}
            onOpenAccountCenter={onOpenAccountCenter}
            onOpenScheduleEditor={() => onOpenToolboxFeature("schedule-editor")}
          />
        </div>

        <aside className="home-layout__aside" aria-label="校园状态概览">
          <section className="home-metrics" aria-label="快捷指标">
            <ElectricityMetricCard
              refreshKey={dataRevision}
              onOpenDetail={() => onOpenToolboxFeature("electricity")}
              onStatusChange={handleElectricityStatus}
            />
            <TasksMetricCard
              refreshKey={dataRevision}
              onOpenDetail={() => onOpenToolboxFeature("tasks")}
              onStatusChange={handleTasksStatus}
            />
          </section>

          <LibrarySeatMetricCard
            refreshKey={dataRevision}
            onOpenDetail={() => onOpenToolboxFeature("library-seat")}
            onStatusChange={handleSeatStatus}
          />

          {latestSyncRelative && (
            <p
              className="home-sync-note tabular"
              title={
                latestMetricSyncedAt
                  ? `指标数据最近同步于 ${latestMetricSyncedAt}`
                  : undefined
              }
              data-testid="home-sync-note"
            >
              状态同步于 {latestSyncRelative}
            </p>
          )}
        </aside>
      </div>
    </div>
  );
}
