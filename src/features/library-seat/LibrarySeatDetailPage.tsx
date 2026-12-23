import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronLeft, ExternalLink, RefreshCw } from "lucide-react";
import { SCHOOL_MANIFEST } from "../../platform/schoolConfig";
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
  subscribeLibrarySeatSyncProgress,
  VALID_LIBRARY_ZONE_CATALOG,
} from "./api";
import { LIBRARY_SEAT_SNAPSHOT_CACHE_KEY } from "./LibrarySeatMetricCard";
import { MySeatBanner } from "./MySeatBanner";
import {
  SeatActionModal,
  type PendingSeatModalAction,
} from "./SeatActionModal";
import { SeatGuideModal } from "./SeatGuideModal";
import { SeatWatchModal } from "./SeatWatchModal";
import { SeatWatchStatusBar } from "./SeatWatchStatusBar";
import {
  computeShanghaiServiceWindow,
  hasReadSeatGuide,
  markSeatGuideRead,
} from "./seatViewUtils";
import type {
  AutoAssistStartInput,
  AutoAssistStatus,
  LibrarySeatSnapshot,
  LibrarySeatSyncProgress,
  SeatItem,
  ZoneSummary,
} from "./types";
import { ZoneSeatExplorer } from "./ZoneSeatExplorer";
import "./librarySeat.css";

/** 进入座位页时本地缓存超过该新鲜期（2 分钟）则自动刷新 */
const AUTO_REFRESH_STALE_MS = 2 * 60_000;

function isTimestampStale(iso: string | null | undefined): boolean {
  if (!iso) return true;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return true;
  return Date.now() - ms > AUTO_REFRESH_STALE_MS;
}

function shouldAutoRefreshSixZones(snapshot: LibrarySeatSnapshot | null): boolean {
  if (!snapshot) return true;
  if (snapshot.zones.length < VALID_LIBRARY_ZONE_CATALOG.length) return true;
  if (snapshot.zones.some((z) => z.availableCount == null || z.totalCount == null)) {
    return true;
  }
  return isTimestampStale(snapshot.lastSyncedAt);
}

interface LibrarySeatDetailPageProps {
  refreshKey?: number;
  onBack: () => void;
  onOpenAccountCenter: () => void;
  /** 可选外部注入快照，便于确定性冒烟测试 */
  snapshotOverride?: LibrarySeatSnapshot | null;
  /** 可选外部注入空位提醒状态，便于确定性冒烟测试 */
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
  const [guideOpen, setGuideOpen] = useState<boolean>(
    () => snapshotOverride === undefined && !hasReadSeatGuide()
  );
  const [watchModalOpen, setWatchModalOpen] = useState(false);
  const [pendingModal, setPendingModal] =
    useState<PendingSeatModalAction | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [feedbackTone, setFeedbackTone] = useState<FloatingNoticeTone>("info");
  const [loadError, setLoadError] = useState<string | null>(null);
  const [initialSnapshotResolved, setInitialSnapshotResolved] = useState(
    () => snapshotOverride !== undefined
  );
  const [syncProgress, setSyncProgress] =
    useState<LibrarySeatSyncProgress | null>(null);
  const [liveZoneOverrides, setLiveZoneOverrides] = useState<
    Record<string, ZoneSummary>
  >({});
  const autoRefreshedKeyRef = useRef<number | null>(null);
  const selectedZoneRef = useRef(selectedZone);
  selectedZoneRef.current = selectedZone;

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

  const handleCloseGuide = () => {
    markSeatGuideRead();
    setGuideOpen(false);
  };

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
      setInitialSnapshotResolved(true);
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

  // 订阅全 6 区扫描实时进度：每扫完一个楼层即刻更新对应余座数字
  useEffect(() => {
    if (snapshotOverride !== undefined) return;
    let cancelled = false;
    let unlisten: (() => void) | null = null;

    void subscribeLibrarySeatSyncProgress((payload) => {
      if (cancelled) return;
      if (payload.phase === "running") {
        setSyncProgress(payload);
        const latest = payload.latestZone;
        if (latest) {
          setLiveZoneOverrides((prev) => ({
            ...prev,
            [latest.zone]: latest,
          }));
        }
      } else {
        setSyncProgress(null);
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
  }, [snapshotOverride]);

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

      const shouldReloadSnapshot =
        payload.phase === "candidateFound" ||
        (phaseChanged &&
          (payload.phase === "polling" || payload.phase === "stopped")) ||
        zoneChanged ||
        availChanged;

      if (shouldReloadSnapshot) {
        const reloadZone =
          payload.candidates[0]?.zone ??
          payload.targetZone ??
          selectedZoneRef.current;
        void getLibrarySeatSnapshot(reloadZone).then((res) => {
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

  const handleRefreshMySeatSilent = () =>
    runAction("refresh-my-seat", async () => {
      const res = await refreshMyLibrarySeat();
      if (!mountedRef.current) return;
      if (res.ok && res.data) {
        setSessionStatus("authenticated");
        setFetchedSnapshot(res.data);
        writeMemorySnapshot(
          LIBRARY_SEAT_SNAPSHOT_CACHE_KEY,
          res.data,
          refreshKey
        );
        setLoadError(null);
      } else {
        applySnapshotResult(res);
      }
    });

  const handleRefreshZone = (zoneName: string) =>
    runAction("refresh-zone", async () => {
      const res = await refreshLibrarySeatZone(zoneName);
      if (!mountedRef.current) return;
      applySnapshotResult(res, zoneName);
    });

  const handleRefreshAllZones = (silentAuto = false) =>
    runAction("refresh-all", async () => {
      setLiveZoneOverrides({});
      setSyncProgress({
        phase: "running",
        completedZones: 0,
        totalZones: VALID_LIBRARY_ZONE_CATALOG.length,
        currentZone: null,
        percent: 5,
        message: "正在刷新全部 6 个楼层余座…",
        latestZone: null,
      });
      try {
        const res = await refreshAllLibrarySeatZones(selectedZone);
        if (!mountedRef.current) return;
        setLiveZoneOverrides({});
        if (silentAuto && res.ok) {
          setSessionStatus("authenticated");
          if (res.data) {
            setFetchedSnapshot(res.data);
            writeMemorySnapshot(
              LIBRARY_SEAT_SNAPSHOT_CACHE_KEY,
              res.data,
              refreshKey
            );
          }
          setLoadError(null);
        } else {
          applySnapshotResult(res, selectedZone);
        }
      } finally {
        if (mountedRef.current) {
          setSyncProgress(null);
        }
      }
    });

  // 已授权进入页面时：无座默认自动刷全 6 区；持座仅轻量刷「我的座位」考勤状态
  useEffect(() => {
    if (
      snapshotOverride !== undefined ||
      !initialSnapshotResolved ||
      sessionStatus !== "authenticated" ||
      busy ||
      autoRefreshedKeyRef.current === refreshKey
    ) {
      return;
    }
    autoRefreshedKeyRef.current = refreshKey;
    if (fetchedSnapshot?.mySeat.hasSeat) {
      if (isTimestampStale(fetchedSnapshot.mySeat.lastSyncedAt)) {
        void handleRefreshMySeatSilent();
      }
      return;
    }
    if (shouldAutoRefreshSixZones(fetchedSnapshot)) {
      void handleRefreshAllZones(true);
    }
  }, [
    snapshotOverride,
    initialSnapshotResolved,
    sessionStatus,
    busy,
    refreshKey,
    fetchedSnapshot,
  ]);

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
      if (res.ok) {
        setWatchModalOpen(false);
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

  const liveZones = useMemo(() => {
    if (Object.keys(liveZoneOverrides).length === 0) {
      return effectiveSnapshot.zones;
    }
    return effectiveSnapshot.zones.map(
      (item) => liveZoneOverrides[item.zone] ?? item
    );
  }, [effectiveSnapshot.zones, liveZoneOverrides]);

  const effectiveSyncProgress: LibrarySeatSyncProgress | null =
    syncProgress ??
    (busyMode === "refresh-zone"
      ? {
          phase: "running",
          completedZones: 0,
          totalZones: 1,
          currentZone: selectedZone,
          percent: 35,
          message: `正在刷新 ${selectedZone} 座位图…`,
          latestZone: null,
        }
      : null);

  const bannerMessage = loadError ?? feedback;

  return (
    <div className="library-seat-detail" data-testid="library-seat-detail-page">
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

        <h1 className="subpage-topbar__title">图书馆座位</h1>

        <div className="subpage-topbar__right">
          <button
            type="button"
            className="subpage-topbar__action"
            disabled={busy}
            onClick={() => handleRefreshAllZones(false)}
            aria-label="刷新全部 6 个楼层与我的座位"
            data-testid="library-topbar-refresh-btn"
          >
            <RefreshCw
              size={14}
              strokeWidth={1.9}
              className={busyMode === "refresh-all" ? "seat-spin" : undefined}
              aria-hidden="true"
            />
            <span>{busyMode === "refresh-all" ? "刷新中" : "刷新"}</span>
          </button>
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
        onOpenGuide={() => setGuideOpen(true)}
        onOpenAccountCenter={onOpenAccountCenter}
      />

      {!effectiveSnapshot.mySeat.hasSeat && (
        <SeatWatchStatusBar
          status={effectiveAutoStatus}
          hasMySeat={effectiveSnapshot.mySeat.hasSeat}
          busy={busy}
          onStop={handleStopAssist}
          onSelectCandidate={(seat) =>
            setPendingModal({ kind: "reserve", seat })
          }
          onOpenAccountCenter={onOpenAccountCenter}
        />
      )}

      <ZoneSeatExplorer
        zones={liveZones}
        selectedZoneName={selectedZone}
        activeZone={effectiveSnapshot.activeZone}
        hasMySeat={effectiveSnapshot.mySeat.hasSeat}
        isWatchRunning={effectiveAutoStatus.running}
        busy={busy}
        refreshingZone={busyMode === "refresh-zone"}
        syncProgress={effectiveSyncProgress}
        onSelectZone={handleSelectZone}
        onRefreshZone={handleRefreshZone}
        onOpenWatchModal={() => setWatchModalOpen(true)}
        onClickSeat={handleClickSeat}
      />

      <div className="seat-footer-bar">
        <span className="seat-footnote">
          来源：{SCHOOL_MANIFEST.librarySeat?.sourceLabel ?? `${SCHOOL_MANIFEST.schoolName}图书馆固定座位系统`}
        </span>
        <button
          type="button"
          className="btn-ghost seat-official-link"
          disabled={busy}
          onClick={handleOpenOfficial}
          data-testid="library-open-official-btn"
        >
          <ExternalLink size={14} strokeWidth={1.8} aria-hidden="true" />
          <span>官方预约页</span>
        </button>
      </div>

      <SeatGuideModal open={guideOpen} onClose={handleCloseGuide} />

      <SeatWatchModal
        open={watchModalOpen}
        zones={liveZones}
        activeZone={effectiveSnapshot.activeZone}
        defaultZone={selectedZone}
        isWindowOpen={effectiveOpenWindow.isOpen}
        submitting={busyMode === "assist-start"}
        onSubmit={handleStartAssist}
        onClose={() => setWatchModalOpen(false)}
      />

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
