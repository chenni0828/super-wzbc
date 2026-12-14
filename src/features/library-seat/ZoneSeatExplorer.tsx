import { useMemo, useState } from "react";
import { RefreshCw, Search } from "lucide-react";
import { filterZoneSubareas } from "./seatViewUtils";
import type {
  SeatItem,
  ZoneSeatsSnapshot,
  ZoneSummary,
} from "./types";

interface ZoneSeatExplorerProps {
  zones: ZoneSummary[];
  selectedZoneName: string;
  activeZone: ZoneSeatsSnapshot | null;
  hasMySeat: boolean;
  busy: boolean;
  onSelectZone: (zoneName: string) => void;
  onRefreshZone: (zoneName: string) => void;
  onRefreshAllZones: () => void;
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
  busy,
  onSelectZone,
  onRefreshZone,
  onRefreshAllZones,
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

  return (
    <section className="seat-explorer" aria-label="分区域余座浏览与选座">
      <div className="seat-explorer__head">
        <div>
          <h2 className="seat-explorer__title">楼层区域与余座</h2>
          <p className="seat-explorer__subtitle tabular">
            {totalAcrossZones.fetchedZones > 0
              ? `已缓存 ${totalAcrossZones.fetchedZones}/${zones.length} 个有效区域，共 ${totalAcrossZones.available} / ${totalAcrossZones.total} 座可预约（已自动排除测试区）`
              : "共 6 个有效楼层区域（已自动排除测试区），选择区域即可拉取最新余座"}
          </p>
        </div>

        <div className="seat-explorer__head-actions">
          <button
            type="button"
            className="btn-secondary"
            disabled={busy}
            onClick={() => onRefreshZone(selectedZoneName)}
            data-testid="library-refresh-zone-btn"
          >
            <RefreshCw size={14} strokeWidth={1.8} aria-hidden="true" />
            <span>刷新本区</span>
          </button>
          <button
            type="button"
            className="btn-ghost"
            disabled={busy}
            onClick={onRefreshAllZones}
            data-testid="library-refresh-all-btn"
          >
            全 6 区扫描
          </button>
        </div>
      </div>

      <div className="seat-zone-strip" role="tablist" aria-label="楼层区域选择">
        {zones.map((item) => {
          const isActive = item.zone === selectedZoneName;
          const hasAvail = (item.availableCount ?? 0) > 0;
          return (
            <button
              key={item.zone}
              type="button"
              role="tab"
              aria-selected={isActive}
              className={`seat-zone-chip${isActive ? " is-active" : ""}${hasAvail ? " has-available" : ""}`}
              onClick={() => {
                setSelectedSubarea("ALL");
                onSelectZone(item.zone);
              }}
              data-testid={`library-zone-tab-${item.zone}`}
            >
              <span className="seat-zone-chip__name">{item.zone}</span>
              <span className="seat-zone-chip__count tabular">
                {item.availableCount != null && item.totalCount != null
                  ? `余 ${item.availableCount} / ${item.totalCount}`
                  : "未拉取"}
              </span>
            </button>
          );
        })}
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
                全部分区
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
            placeholder="搜索桌号或座号（如 12、004）"
            onChange={(e) => setKeyword(e.target.value)}
            aria-label="搜索桌号或座位号"
            data-testid="library-seat-search"
          />
        </label>
      </div>

      <div className="seat-legend" aria-label="座位状态图例">
        <span className="seat-legend__item">
          <i className="seat-dot seat-dot--available" aria-hidden="true" />
          <span>可预约（点击提交）</span>
        </span>
        <span className="seat-legend__item">
          <i className="seat-dot seat-dot--mine" aria-hidden="true" />
          <span>我的座位（点击取消）</span>
        </span>
        <span className="seat-legend__item">
          <i className="seat-dot seat-dot--occupied" aria-hidden="true" />
          <span>已被预约</span>
        </span>
        <span className="seat-legend__item">
          <i className="seat-dot seat-dot--unavailable" aria-hidden="true" />
          <span>停用</span>
        </span>
      </div>

      {!activeZone || activeZone.zone !== selectedZoneName ? (
        <div className="seat-empty-box" data-testid="library-zone-empty">
          <p className="seat-empty-box__title">
            「{selectedZoneName}」尚未拉取座位数据
          </p>
          <p className="seat-empty-box__desc">
            单区仅约 1–22 KB，点击下方即可即时加载该楼层全部桌位与可预约状态。
          </p>
          <button
            type="button"
            className="btn-secondary"
            disabled={busy}
            onClick={() => onRefreshZone(selectedZoneName)}
          >
            拉取「{selectedZoneName}」座位图
          </button>
        </div>
      ) : filteredSubareas.length === 0 ? (
        <div className="seat-empty-box" data-testid="library-zone-filtered-empty">
          <p className="seat-empty-box__title">
            {onlyAvailable
              ? `「${activeZone.zone}」当前暂无可预约空座`
              : "没有匹配当前筛选条件的座位"}
          </p>
          <p className="seat-empty-box__desc">
            {onlyAvailable
              ? "固定专座为学期制分配，日常余座较少；可切换其他楼层或开启上方「半自动余座辅助」拾漏。"
              : "请清空搜索关键词或切换分区查看全部桌位。"}
          </p>
          {(onlyAvailable || keyword || effectiveSubarea !== "ALL") && (
            <button
              type="button"
              className="btn-secondary"
              onClick={() => {
                setOnlyAvailable(false);
                setSelectedSubarea("ALL");
                setKeyword("");
              }}
            >
              重置筛选条件
            </button>
          )}
        </div>
      ) : (
        <div className="seat-subarea-list" data-testid="library-zone-desks">
          {filteredSubareas.map((sub) => (
            <div key={sub.subarea} className="seat-subarea-block">
              <div className="seat-subarea-block__head">
                <h3 className="seat-subarea-block__title">{sub.subarea}</h3>
                <span className="seat-subarea-block__meta tabular">
                  可约 {sub.availableCount} / {sub.totalCount} 座 · {sub.desks.length} 桌
                </span>
              </div>

              <div className="seat-desk-grid">
                {sub.desks.map((desk) => (
                  <article key={`${sub.subarea}-${desk.desk}`} className="seat-desk-card">
                    <div className="seat-desk-card__head tabular">
                      <span className="seat-desk-card__name">{desk.desk} 桌</span>
                      <span className="seat-desk-card__stat">
                        余 {desk.availableCount}/{desk.totalCount}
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
                                ? "你当前已持有固定座位，须先取消原座位后才可新约"
                                : getSeatAriaLabel(seat)
                            }
                            data-testid={`seat-cell-${seat.seatId}`}
                            data-status={seat.status}
                          >
                            <span className="seat-cell__num tabular">
                              {seat.seatNumber}
                            </span>
                            <span className="seat-cell__tag">
                              {seat.status === "available"
                                ? "可约"
                                : seat.status === "mine"
                                  ? "我的"
                                  : seat.status === "occupied"
                                    ? "已占"
                                    : "停用"}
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
    </section>
  );
}
