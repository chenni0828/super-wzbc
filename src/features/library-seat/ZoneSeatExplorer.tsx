import { useMemo, useState } from "react";
import { Armchair, BellRing, RefreshCw, Search, X } from "lucide-react";
import {
  EmptyStateCard,
  type EmptyStateAction,
} from "../../shared/EmptyStateCard";
import { InlineSyncProgress } from "../../shared/InlineSyncProgress";
import { filterZoneSubareas } from "./seatViewUtils";
import type {
  LibrarySeatSyncProgress,
  SeatItem,
  ZoneSeatsSnapshot,
  ZoneSummary,
} from "./types";

interface ZoneSeatExplorerProps {
  zones: ZoneSummary[];
  selectedZoneName: string;
  activeZone: ZoneSeatsSnapshot | null;
  hasMySeat: boolean;
  isWatchRunning: boolean;
  busy: boolean;
  refreshingZone: boolean;
  syncProgress?: LibrarySeatSyncProgress | null;
  onSelectZone: (zoneName: string) => void;
  onRefreshZone: (zoneName: string) => void;
  onOpenWatchModal: () => void;
  onClickSeat: (seat: SeatItem) => void;
}

function getSeatAriaLabel(seat: SeatItem): string {
  const statusText =
    seat.status === "available"
      ? "可预约"
      : seat.status === "mine"
        ? "我的座位，点击可取消预约"
        : seat.status === "occupied"
          ? "已被他人预约"
          : "不可用";
  return `${seat.zone} ${seat.subarea} ${seat.desk} 桌 ${seat.seatNumber} 号，${statusText}`;
}

export function ZoneSeatExplorer({
  zones,
  selectedZoneName,
  activeZone,
  hasMySeat,
  isWatchRunning,
  busy,
  refreshingZone,
  syncProgress = null,
  onSelectZone,
  onRefreshZone,
  onOpenWatchModal,
  onClickSeat,
}: ZoneSeatExplorerProps) {
  const [onlyAvailable, setOnlyAvailable] = useState(false);
  const [selectedSubarea, setSelectedSubarea] = useState("ALL");
  const [keyword, setKeyword] = useState("");

  const subareaNames = useMemo(
    () => (activeZone ? activeZone.subareas.map((s) => s.subarea) : []),
    [activeZone]
  );

  const effectiveSubarea =
    selectedSubarea !== "ALL" && !subareaNames.includes(selectedSubarea)
      ? "ALL"
      : selectedSubarea;

  const filteredSubareas = useMemo(
    () =>
      filterZoneSubareas(activeZone, {
        onlyAvailable,
        subarea: effectiveSubarea,
        keyword,
      }),
    [activeZone, onlyAvailable, effectiveSubarea, keyword]
  );

  const totalAcrossZones = useMemo(() => {
    let available = 0;
    let total = 0;
    let fetchedZones = 0;
    for (const z of zones) {
      if (z.availableCount != null && z.totalCount != null) {
        available += z.availableCount;
        total += z.totalCount;
        fetchedZones += 1;
      }
    }
    return { available, total, fetchedZones };
  }, [zones]);

  const currentZoneSummary = useMemo(
    () => zones.find((z) => z.zone === selectedZoneName) ?? null,
    [zones, selectedZoneName]
  );

  return (
    <section className="seat-explorer" aria-label="楼层余座与选座">
      <div className="seat-explorer__head">
        <div className="seat-explorer__overview">
          <h2 className="seat-explorer__title">全馆余座</h2>
          <span className="seat-explorer__total tabular">
            {totalAcrossZones.fetchedZones > 0 ? (
              <>
                <strong
                  className={
                    totalAcrossZones.available > 0 ? "is-available" : undefined
                  }
                >
                  {totalAcrossZones.available}
                </strong>
                <span>
                  {" "}
                  / {totalAcrossZones.total} 可约
                </span>
              </>
            ) : (
              "6 个楼层区域"
            )}
          </span>
        </div>

        {!hasMySeat && (
          <button
            type="button"
            className={`btn-secondary seat-compact-btn${isWatchRunning ? " is-active" : ""}`}
            disabled={busy || isWatchRunning}
            onClick={onOpenWatchModal}
            data-testid="library-open-watch-btn"
          >
            <BellRing size={14} strokeWidth={1.9} aria-hidden="true" />
            <span>{isWatchRunning ? "提醒中" : "空位提醒"}</span>
          </button>
        )}
      </div>

      {syncProgress && syncProgress.phase === "running" && (
        <InlineSyncProgress
          message={syncProgress.message}
          percent={syncProgress.totalZones > 1 ? syncProgress.percent : null}
          counterLabel={
            syncProgress.totalZones > 1
              ? `${syncProgress.completedZones}/${syncProgress.totalZones} 区`
              : null
          }
          testId="library-seat-sync-progress"
        />
      )}

      <div
        className="seat-zone-matrix"
        role="tablist"
        aria-label="选择楼层区域"
      >
        {zones.map((item) => {
          const isActive = item.zone === selectedZoneName;
          const hasAvail = (item.availableCount ?? 0) > 0;
          const isScanning =
            syncProgress?.phase === "running" &&
            syncProgress.currentZone === item.zone;
          return (
            <button
              key={item.zone}
              type="button"
              role="tab"
              aria-selected={isActive}
              className={`seat-zone-tile${isActive ? " is-active" : ""}${hasAvail ? " has-available" : ""}${isScanning ? " is-scanning" : ""}`}
              onClick={() => {
                setSelectedSubarea("ALL");
                onSelectZone(item.zone);
              }}
              data-testid={`library-zone-tab-${item.zone}`}
            >
              <span className="seat-zone-tile__name">{item.zone}</span>
              <span className="seat-zone-tile__count tabular">
                {isScanning ? (
                  "扫描中…"
                ) : item.availableCount != null && item.totalCount != null ? (
                  <>
                    <strong className="seat-zone-tile__avail">
                      {item.availableCount > 0
                        ? `余 ${item.availableCount}`
                        : "已满"}
                    </strong>
                    <span className="seat-zone-tile__total">
                      /{item.totalCount}
                    </span>
                  </>
                ) : (
                  <span className="seat-zone-tile__total">未拉取</span>
                )}
              </span>
            </button>
          );
        })}
      </div>

      <div className="seat-current-zone">
        <div className="seat-current-zone__head">
          <div className="seat-current-zone__title-row">
            <h3 className="seat-current-zone__name">{selectedZoneName}</h3>
            {currentZoneSummary?.availableCount != null &&
              currentZoneSummary.totalCount != null && (
                <span className="seat-current-zone__meta tabular">
                  余 {currentZoneSummary.availableCount} /{" "}
                  {currentZoneSummary.totalCount} 座
                </span>
              )}
          </div>

          <button
            type="button"
            className="btn-ghost seat-compact-btn seat-zone-refresh-btn"
            disabled={busy}
            onClick={() => onRefreshZone(selectedZoneName)}
            data-testid="library-refresh-zone-btn"
          >
            <RefreshCw
              size={13}
              strokeWidth={1.9}
              className={refreshingZone ? "seat-spin" : undefined}
              aria-hidden="true"
            />
            <span>{refreshingZone ? "刷新中" : "刷新本区"}</span>
          </button>
        </div>

        <div className="seat-filter-bar">
          <div className="seat-filter-bar__left">
            <button
              type="button"
              className={`seat-filter-toggle${onlyAvailable ? " is-active" : ""}`}
              aria-pressed={onlyAvailable}
              onClick={() => setOnlyAvailable((prev) => !prev)}
              data-testid="library-filter-only-available"
            >
              仅看可预约
            </button>

            {subareaNames.length > 1 && (
              <div className="seat-subarea-pills" aria-label="分区筛选">
                <button
                  type="button"
                  className={`seat-subarea-pill${effectiveSubarea === "ALL" ? " is-active" : ""}`}
                  onClick={() => setSelectedSubarea("ALL")}
                >
                  全部
                </button>
                {subareaNames.map((sub) => (
                  <button
                    key={sub}
                    type="button"
                    className={`seat-subarea-pill${effectiveSubarea === sub ? " is-active" : ""}`}
                    onClick={() => setSelectedSubarea(sub)}
                  >
                    {sub}
                  </button>
                ))}
              </div>
            )}
          </div>

          <label className="seat-search">
            <Search size={14} strokeWidth={1.8} aria-hidden="true" />
            <input
              type="search"
              value={keyword}
              placeholder="搜桌号或座号"
              onChange={(e) => setKeyword(e.target.value)}
              aria-label="搜索桌号或座位号"
              data-testid="library-seat-search"
            />
            {keyword && (
              <button
                type="button"
                className="seat-search__clear"
                aria-label="清空搜索关键词"
                onClick={() => setKeyword("")}
              >
                <X size={13} strokeWidth={2} aria-hidden="true" />
              </button>
            )}
          </label>
        </div>

        <div className="seat-legend" aria-label="座位状态图例">
          <span className="seat-legend__item">
            <i className="seat-dot seat-dot--available" aria-hidden="true" />
            <span>可预约</span>
          </span>
          <span className="seat-legend__item">
            <i className="seat-dot seat-dot--mine" aria-hidden="true" />
            <span>我的</span>
          </span>
          <span className="seat-legend__item">
            <i className="seat-dot seat-dot--occupied" aria-hidden="true" />
            <span>已占</span>
          </span>
          <span className="seat-legend__item">
            <i className="seat-dot seat-dot--unavailable" aria-hidden="true" />
            <span>停用</span>
          </span>
        </div>

        {!activeZone || activeZone.zone !== selectedZoneName ? (
          <EmptyStateCard
            tone="inset"
            testId="library-zone-empty"
            icon={<Armchair size={17} strokeWidth={1.8} />}
            title={`「${selectedZoneName}」尚未加载座位图`}
            actions={[
              {
                label: "拉取本区座位图",
                disabled: busy,
                showChevron: false,
                onClick: () => onRefreshZone(selectedZoneName),
              },
            ]}
          />
        ) : filteredSubareas.length === 0 ? (
          (() => {
            const actions: EmptyStateAction[] = [];
            if (onlyAvailable || keyword || effectiveSubarea !== "ALL") {
              actions.push({
                label: "重置筛选",
                variant: "ghost",
                onClick: () => {
                  setOnlyAvailable(false);
                  setSelectedSubarea("ALL");
                  setKeyword("");
                },
              });
            }
            if (onlyAvailable && !hasMySeat && !isWatchRunning) {
              actions.push({
                label: "开启空位提醒",
                variant: "primary",
                disabled: busy,
                onClick: onOpenWatchModal,
              });
            }
            return (
              <EmptyStateCard
                tone="inset"
                testId="library-zone-filtered-empty"
                icon={<Armchair size={17} strokeWidth={1.8} />}
                title={
                  onlyAvailable
                    ? `「${activeZone.zone}」暂无可预约空座`
                    : "没有匹配的座位"
                }
                actions={actions}
              />
            );
          })()
        ) : (
          <div className="seat-subarea-list" data-testid="library-zone-desks">
            {filteredSubareas.map((sub) => (
              <div key={sub.subarea} className="seat-subarea-block">
                <div className="seat-subarea-block__head">
                  <h4 className="seat-subarea-block__title">{sub.subarea}</h4>
                  <span className="seat-subarea-block__meta tabular">
                    余 {sub.availableCount} / {sub.totalCount} ·{" "}
                    {sub.desks.length} 桌
                  </span>
                </div>

                <div className="seat-desk-grid">
                  {sub.desks.map((desk) => (
                    <article
                      key={`${sub.subarea}-${desk.desk}`}
                      className="seat-desk-card"
                    >
                      <div className="seat-desk-card__head tabular">
                        <span className="seat-desk-card__name">
                          {desk.desk} 桌
                        </span>
                        <span className="seat-desk-card__stat">
                          {desk.availableCount}/{desk.totalCount}
                        </span>
                      </div>

                      <div className="seat-desk-card__seats">
                        {desk.seats.map((seat) => {
                          const clickable =
                            seat.status === "mine" ||
                            (seat.status === "available" && !hasMySeat);
                          return (
                            <button
                              key={seat.seatId}
                              type="button"
                              className={`seat-cell seat-cell--${seat.status}`}
                              disabled={busy || !clickable}
                              onClick={() => onClickSeat(seat)}
                              aria-label={getSeatAriaLabel(seat)}
                              title={
                                seat.status === "available" && hasMySeat
                                  ? "已有固定座位，取消原座位后才可新约"
                                  : getSeatAriaLabel(seat)
                              }
                              data-testid={`seat-cell-${seat.seatId}`}
                              data-status={seat.status}
                            >
                              <span className="seat-cell__num tabular">
                                {seat.seatNumber}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    </article>
                  ))}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}
