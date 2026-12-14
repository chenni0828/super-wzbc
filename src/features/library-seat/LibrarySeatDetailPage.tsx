import { useEffect, useRef, useState } from "react";
import { ArrowLeft, ExternalLink, RefreshCw } from "lucide-react";
import {
  FloatingNotice,
  type FloatingNoticeTone,
} from "../../shared/FloatingNotice";
import {
  invalidateMemorySnapshot,
  readMemorySnapshot,
  writeMemorySnapshot,
} from "../../shared/snapshotCache";
import { useLiveClock } from "../../shared/useLiveClock";
import { useSnapshotRequests } from "../../shared/useSnapshotRequests";
import { computeShanghaiServiceWindow } from "./seatViewUtils";
import { listAccountStates } from "../account/api";
import type { AccountConnectionStatus } from "../account/types";
import {
  cancelLibrarySeat,
  createEmptyLibrarySeatSnapshot,
  createIdleAutoAssistStatus,
  getAutoAssistStatus,
  getLibrarySeatSnapshot,
  openLibrarySeatOfficialPage,
  refreshAllLibrarySeatZones,
  refreshLibrarySeatZone,
  refreshMyLibrarySeat,
  reserveLibrarySeat,
  startAutoAssist,
  stopAutoAssist,
  subscribeAutoAssistStatus,
  VALID_LIBRARY_ZONE_CATALOG,
} from "./api";
import { AutoAssistPanel } from "./AutoAssistPanel";
import { LIBRARY_SEAT_SNAPSHOT_CACHE_KEY } from "./LibrarySeatMetricCard";
import { MySeatBanner } from "./MySeatBanner";
import {
  SeatActionModal,
  type PendingSeatModalAction,
} from "./SeatActionModal";
import type {
  AutoAssistStartInput,
  AutoAssistStatus,
  LibrarySeatSnapshot,
  SeatItem,
} from "./types";
import { ZoneSeatExplorer } from "./ZoneSeatExplorer";
import "./librarySeat.css";

interface LibrarySeatDetailPageProps {
  refreshKey?: number;
  onBack: () => void;
  onOpenAccountCenter: () => void;
  /** 可选外部注入快照，便于确定性冒烟测试 */
  snapshotOverride?: LibrarySeatSnapshot | null;
  /** 可选外部注入半自动辅助状态，便于确定性冒烟测试 */
  autoStatusOverride?: AutoAssistStatus | null;
}

export function LibrarySeatDetailPage({
  refreshKey = 0,
  onBack,
  onOpenAccountCenter,
  snapshotOverride,
  autoStatusOverride,
}: LibrarySeatDetailPageProps) {
  const [fetchedSnapshot, setFetchedSnapshot] =
    useState<LibrarySeatSnapshot | null>(() =>
      snapshotOverride !== undefined
        ? null
        : readMemorySnapshot<LibrarySeatSnapshot>(
            LIBRARY_SEAT_SNAPSHOT_CACHE_KEY,
            refreshKey
          )
    );
  const [sessionStatus, setSessionStatus] =
    useState<AccountConnectionStatus>("unauthenticated");
  const [selectedZone, setSelectedZone] = useState<string>(
    () =>
      snapshotOverride?.activeZone?.zone ??
      snapshotOverride?.mySeat.zone ??
      VALID_LIBRARY_ZONE_CATALOG[0].zone
  );
  const [autoStatus, setAutoStatus] = useState<AutoAssistStatus>(
    () => autoStatusOverride ?? createIdleAutoAssistStatus()
  );
  const [pendingModal, setPendingModal] =
    useState<PendingSeatModalAction | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [feedbackTone, setFeedbackTone] = useState<FloatingNoticeTone>("info");
  const [loadError, setLoadError] = useState<string | null>(null);
  const lastAssistEventRef = useRef<{
    phase: AutoAssistStatus["phase"] | null;
    zone: string | null;
    avail: number | null;
  }>({ phase: null, zone: null, avail: null });

  const liveNowMs = useLiveClock({
    intervalMs: 30_000,
    enabled: snapshotOverride === undefined,
  });

  const { mountedRef, busyMode, beginRead, runAction, reloadTick, reload } =
    useSnapshotRequests<
      | "refresh-my-seat"
      | "refresh-zone"
      | "refresh-all"
      | "open-official"
      | "assist-start"
      | "assist-stop"
      | "seat-mutation"
    >();
  const busy = busyMode !== null;

  useEffect(() => {
    if (snapshotOverride !== undefined) return;
    let active = true;
    void listAccountStates().then((res) => {
      if (!active || !res.data) return;
      const portal = res.data.find((acc) => acc.providerId === "portal");
      const qd = portal?.subSessions.find((s) => s.serviceId === "electricity");
      if (qd) {
        setSessionStatus(qd.status);
      }
    });
    return () => {
      active = false;
    };
  }, [refreshKey, snapshotOverride]);

  useEffect(() => {
    if (snapshotOverride !== undefined) return;
    const isCurrent = beginRead();
    if (!isCurrent) return;
    void getLibrarySeatSnapshot().then((res) => {
      if (!isCurrent()) return;
      if (!res.ok) {
        setLoadError(res.message || "读取本地图书馆座位缓存失败");
        return;
      }
      setLoadError(null);
      if (res.data) {
        setFetchedSnapshot(res.data);
        writeMemorySnapshot(
          LIBRARY_SEAT_SNAPSHOT_CACHE_KEY,
          res.data,
          refreshKey
        );
        const preferred =
          res.data.activeZone?.zone ??
          res.data.mySeat.zone ??
          VALID_LIBRARY_ZONE_CATALOG[0].zone;
        setSelectedZone(preferred);
      }
    });
  }, [refreshKey, snapshotOverride, reloadTick, beginRead]);

  useEffect(() => {
    if (autoStatusOverride !== undefined) return;
    let cancelled = false;
    let unlisten: (() => void) | null = null;

    void getAutoAssistStatus().then((res) => {
      if (!cancelled && res.ok && res.data) {
        setAutoStatus(res.data);
      }
    });

    void subscribeAutoAssistStatus((payload) => {
      if (cancelled) return;
      setAutoStatus(payload);

      const prev = lastAssistEventRef.current;
      const phaseChanged = prev.phase !== payload.phase;
      const zoneChanged = prev.zone !== payload.targetZone;
      const availChanged =
        payload.lastZoneAvailableCount != null &&
        prev.avail !== payload.lastZoneAvailableCount;
      lastAssistEventRef.current = {
        phase: payload.phase,
        zone: payload.targetZone,
        avail: payload.lastZoneAvailableCount,
      };

      // 仅在命中候选、状态发生切换（如停止/刚进入轮询）或目标区余座数真实变化时才重读缓存，避免每 10s 冗余读盘
      const shouldReloadSnapshot =
        payload.phase === "candidateFound" ||
        (phaseChanged &&
          (payload.phase === "polling" || payload.phase === "stopped")) ||
        zoneChanged ||
        availChanged;

      if (shouldReloadSnapshot) {
        void getLibrarySeatSnapshot(payload.targetZone).then((res) => {
          if (!cancelled && res.ok && res.data) {
            setFetchedSnapshot(res.data);
            writeMemorySnapshot(
              LIBRARY_SEAT_SNAPSHOT_CACHE_KEY,
              res.data,
              refreshKey
            );
          }
        });
      }
      if (payload.phase === "sessionExpired") {
        setSessionStatus("expired");
      }
    }).then((dispose) => {
      if (cancelled) {
        dispose();
      } else {
        unlisten = dispose;
      }
    });

    return () => {
      cancelled = true;
      if (unlisten) {
        unlisten();
      }
    };
  }, [autoStatusOverride, refreshKey]);

  const applySnapshotResult = (
    res: {
      ok: boolean;
      code: string;
      message: string;
      data: LibrarySeatSnapshot | null;
    },
    preferredZone?: string
  ) => {
    if (res.ok) {
      setSessionStatus("authenticated");
    } else if (res.code === "SESSION_EXPIRED") {
      setSessionStatus("expired");
    } else if (res.code === "UNAUTHENTICATED") {
      setSessionStatus("unauthenticated");
    }

    if (res.data) {
      setFetchedSnapshot(res.data);
      writeMemorySnapshot(
        LIBRARY_SEAT_SNAPSHOT_CACHE_KEY,
        res.data,
        refreshKey
      );
      if (preferredZone) {
        setSelectedZone(preferredZone);
      } else if (res.data.activeZone?.zone) {
        setSelectedZone(res.data.activeZone.zone);
      }
    }
    setLoadError(null);
    setFeedbackTone(res.ok ? "info" : "error");
    setFeedback(res.message);
  };

  const handleRefreshMySeat = () =>
    runAction("refresh-my-seat", async () => {
      const res = await refreshMyLibrarySeat();
      if (!mountedRef.current) return;
      applySnapshotResult(res);
    });

  const handleRefreshZone = (zoneName: string) =>
    runAction("refresh-zone", async () => {
      const res = await refreshLibrarySeatZone(zoneName);
      if (!mountedRef.current) return;
      applySnapshotResult(res, zoneName);
    });

  const handleRefreshAllZones = () =>
    runAction("refresh-all", async () => {
      const res = await refreshAllLibrarySeatZones(selectedZone);
      if (!mountedRef.current) return;
      applySnapshotResult(res, selectedZone);
    });

  const handleSelectZone = (zoneName: string) => {
    setSelectedZone(zoneName);
    if (snapshotOverride !== undefined) return;
    void getLibrarySeatSnapshot(zoneName).then((res) => {
      if (!mountedRef.current || !res.ok || !res.data) return;
      setFetchedSnapshot(res.data);
      writeMemorySnapshot(
        LIBRARY_SEAT_SNAPSHOT_CACHE_KEY,
        res.data,
        refreshKey
      );
      // 若该区域尚无缓存且已登录，点击即自动拉取单区最新余座
      if (!res.data.activeZone && sessionStatus === "authenticated" && !busy) {
        void handleRefreshZone(zoneName);
      }
    });
  };

  const handleOpenOfficial = () =>
    runAction("open-official", async () => {
      const res = await openLibrarySeatOfficialPage({ useSsoEntry: false });
      if (!mountedRef.current) return;
      setFeedbackTone(res.ok ? "info" : "error");
      setFeedback(res.message);
    });

  const handleStartAssist = (input: AutoAssistStartInput) =>
    runAction("assist-start", async () => {
      const res = await startAutoAssist(input);
      if (!mountedRef.current) return;
      if (res.data) {
        setAutoStatus(res.data);
      }
      if (res.code === "SESSION_EXPIRED") {
        setSessionStatus("expired");
      }
      setFeedbackTone(res.ok ? "info" : "error");
      setFeedback(res.message);
    });

  const handleStopAssist = () =>
    runAction("assist-stop", async () => {
      const res = await stopAutoAssist();
      if (!mountedRef.current) return;
      if (res.data) {
        setAutoStatus(res.data);
      }
      setFeedbackTone(res.ok ? "info" : "error");
      setFeedback(res.message);
    });

  const handleClickSeat = (seat: SeatItem) => {
    if (seat.status === "available") {
      setPendingModal({ kind: "reserve", seat });
    } else if (seat.status === "mine") {
      setPendingModal({
        kind: "cancel",
        seatId: seat.seatId,
        seatLabel: `${seat.zone} · ${seat.subarea} · ${seat.desk} 桌 ${seat.seatNumber} 号`,
        zone: seat.zone,
      });
    }
  };

  const handleRequestCancelFromBanner = () => {
    const mySeat = effectiveSnapshot.mySeat;
    setPendingModal({
      kind: "cancel",
      seatId: mySeat.seatId ?? "",
      seatLabel: mySeat.seatLabel ?? "当前固定座位",
      zone: mySeat.zone,
    });
  };

  const handleConfirmModalAction = () => {
    const action = pendingModal;
    if (!action) return;
    void runAction("seat-mutation", async () => {
      const res =
        action.kind === "reserve"
          ? await reserveLibrarySeat({
              seatId: action.seat.seatId,
              zone: action.seat.zone,
            })
          : await cancelLibrarySeat({
              seatId: action.seatId,
              zone: action.zone,
            });
      if (!mountedRef.current) return;
      setPendingModal(null);
      invalidateMemorySnapshot(LIBRARY_SEAT_SNAPSHOT_CACHE_KEY);
      applySnapshotResult(
        res,
        action.kind === "reserve" ? action.seat.zone : action.zone ?? undefined
      );
    });
  };

  const effectiveSnapshot =
    snapshotOverride !== undefined
      ? snapshotOverride ?? createEmptyLibrarySeatSnapshot()
      : fetchedSnapshot ?? createEmptyLibrarySeatSnapshot();
  const effectiveOpenWindow =
    snapshotOverride !== undefined
      ? effectiveSnapshot.openWindow
      : computeShanghaiServiceWindow(liveNowMs);
  const effectiveAutoStatus =
    autoStatusOverride !== undefined
      ? autoStatusOverride ?? createIdleAutoAssistStatus()
      : autoStatus;

  const bannerMessage = loadError ?? feedback;

  return (
    <div className="library-seat-detail" data-testid="library-seat-detail-page">
      <div className="subpage-topbar">
        <button type="button" className="subpage-topbar__back" onClick={onBack}>
          <ArrowLeft size={18} strokeWidth={1.9} aria-hidden="true" />
          <span>返回功能</span>
        </button>

        <div className="seat-topbar-actions">
          <button
            type="button"
            className="btn-ghost"
            disabled={busy}
            onClick={handleOpenOfficial}
            data-testid="library-open-official-btn"
          >
            <ExternalLink size={14} strokeWidth={1.8} aria-hidden="true" />
            <span>官方预约页</span>
          </button>

          <button
            type="button"
            className="btn-secondary"
            disabled={busy}
            onClick={() => handleRefreshZone(selectedZone)}
            data-testid="library-topbar-refresh-btn"
          >
            <RefreshCw size={15} strokeWidth={1.8} aria-hidden="true" />
            <span>{busy ? "处理中" : "刷新座位"}</span>
          </button>
        </div>
      </div>

      <header className="page-header seat-page-header">
        <div>
          <h1 className="page-header__title">图书馆座位</h1>
          <p className="page-header__subtitle">
            固定专有座位考勤守座、分楼层实时余座与受控半自动辅助
          </p>
        </div>
      </header>

      <FloatingNotice
        message={bannerMessage}
        tone={loadError != null || feedbackTone === "error" ? "error" : "info"}
        actions={
          loadError != null
            ? [
                {
                  label: "重试",
                  disabled: busy,
                  onClick: () => {
                    setFeedback(null);
                    reload();
                  },
                },
              ]
            : undefined
        }
        onClose={() => {
          setFeedback(null);
          setLoadError(null);
        }}
      />

      <MySeatBanner
        mySeat={effectiveSnapshot.mySeat}
        openWindow={effectiveOpenWindow}
        sessionStatus={sessionStatus}
        busy={busy}
        onRequestCancel={handleRequestCancelFromBanner}
        onRefreshMySeat={handleRefreshMySeat}
        onOpenAccountCenter={onOpenAccountCenter}
      />

      <AutoAssistPanel
        status={effectiveAutoStatus}
        activeZone={effectiveSnapshot.activeZone}
        hasMySeat={effectiveSnapshot.mySeat.hasSeat}
        busy={busy}
        onStart={handleStartAssist}
        onStop={handleStopAssist}
        onSelectCandidate={(seat) => setPendingModal({ kind: "reserve", seat })}
        onOpenAccountCenter={onOpenAccountCenter}
      />

      <ZoneSeatExplorer
        zones={effectiveSnapshot.zones}
        selectedZoneName={selectedZone}
        activeZone={effectiveSnapshot.activeZone}
        hasMySeat={effectiveSnapshot.mySeat.hasSeat}
        busy={busy}
        onSelectZone={handleSelectZone}
        onRefreshZone={handleRefreshZone}
        onRefreshAllZones={handleRefreshAllZones}
        onClickSeat={handleClickSeat}
      />

      <details className="seat-guide" data-testid="library-seat-guide">
        <summary className="seat-guide__summary">
          座位预约系统使用指南与考勤规则（v2.0）
        </summary>
        <div className="seat-guide__content">
          <div className="seat-guide__group">
            <strong>一、考勤二维码所在地（跨区域无法签到）</strong>
            <ul>
              <li>图书馆：图书馆一楼大厅</li>
              <li>博闻楼：博闻楼 3 楼出 1、2 号电梯右转</li>
              <li>经世楼：经世楼 2 楼 212 教室</li>
            </ul>
          </div>
          <div className="seat-guide__group">
            <strong>二、预约与考勤周期</strong>
            <ul>
              <li>每日预约及考勤开放时段为 07:00 ~ 21:00；每日限制仅能成功预约 1 次（预约失败不算）；当天主动取消的座位当日无法再次预约该座。</li>
              <li>一次预约使用周期为 30 天（节假日也计算考勤），出勤满 22 天自动续期至学期末；每天仅记录 1 次签到，暂不用签退。</li>
              <li>使用周期内累计缺勤达 9 天即刻自动取消资格（不接受申诉）；擅自撕毁座位标签将取消本学期固定预约资格。</li>
            </ul>
          </div>
          <div className="seat-guide__group">
            <strong>三、个人资料管理与问题反馈</strong>
            <ul>
              <li>贵重物品离开时请随身带走；取消资格或自行退出请尽早带走个人资料，工作人员将定期清理未带走资料。</li>
              <li>系统问题可反馈图书馆：lib@wzbc.edu.cn。本应用不提供任何远程代签到功能。</li>
            </ul>
          </div>
        </div>
      </details>

      <SeatActionModal
        action={pendingModal}
        submitting={busyMode === "seat-mutation"}
        isWindowOpen={effectiveOpenWindow.isOpen}
        onConfirm={handleConfirmModalAction}
        onClose={() => setPendingModal(null)}
      />
    </div>
  );
}
