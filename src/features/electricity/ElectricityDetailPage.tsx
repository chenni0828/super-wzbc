import { useEffect, useMemo, useState } from "react";
import { ArrowLeft, RefreshCw } from "lucide-react";
import { listAccountStates } from "../account/api";
import type { AccountConnectionStatus } from "../account/types";
import { getElectricityDetail, refreshElectricity } from "./api";
import { ElectricityTrendChart } from "./ElectricityTrendChart";
import {
  computeElectricityPrediction,
  formatElectricityCountdownText,
} from "./predictionUtils";
import type { ElectricityDetail } from "./types";
import "./electricity.css";

interface ElectricityDetailPageProps {
  refreshKey?: number;
  onBack: () => void;
  onOpenAccountCenter: () => void;
  /** 可选外部注入详情数据，便于确定性冒烟测试 */
  detailOverride?: ElectricityDetail | null;
  /** 可选覆盖当前时间戳（毫秒），便于确定性冒烟测试 */
  nowMsOverride?: number;
}

type RecordTab = "usage" | "recharge";

export function ElectricityDetailPage({
  refreshKey = 0,
  onBack,
  onOpenAccountCenter,
  detailOverride,
  nowMsOverride,
}: ElectricityDetailPageProps) {
  const [fetchedDetail, setFetchedDetail] = useState<ElectricityDetail | null>(
    null
  );
  const [elecStatus, setElecStatus] =
    useState<AccountConnectionStatus>("unauthenticated");
  const [recordTab, setRecordTab] = useState<RecordTab>("usage");
  const [feedback, setFeedback] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [clockNowMs, setClockNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (nowMsOverride !== undefined) return;
    const syncClock = () => setClockNowMs(Date.now());
    const timer = window.setInterval(syncClock, 60_000);
    const handleVisibility = () => {
      if (document.visibilityState === "visible") {
        syncClock();
      }
    };
    window.addEventListener("focus", syncClock);
    document.addEventListener("visibilitychange", handleVisibility);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", syncClock);
      document.removeEventListener("visibilitychange", handleVisibility);
    };
  }, [nowMsOverride]);

  useEffect(() => {
    if (detailOverride !== undefined) return;
    let active = true;
    void listAccountStates().then((res) => {
      if (!active || !res.data) return;
      const portal = res.data.find((acc) => acc.providerId === "portal");
      const elec = portal?.subSessions.find((s) => s.serviceId === "electricity");
      if (elec) {
        setElecStatus(elec.status);
      }
    });
    return () => {
      active = false;
    };
  }, [refreshKey, detailOverride]);

  useEffect(() => {
    if (detailOverride !== undefined) return;
    let active = true;
    void getElectricityDetail().then((res) => {
      if (!active) return;
      setFetchedDetail(res.data);
    });
    return () => {
      active = false;
    };
  }, [refreshKey, detailOverride]);

  const handleRefresh = async () => {
    setBusy(true);
    const res = await refreshElectricity();
    setBusy(false);
    if (res.ok) {
      setElecStatus("authenticated");
    } else if (res.code === "SESSION_EXPIRED") {
      setElecStatus("expired");
    } else if (res.code === "UNAUTHENTICATED") {
      setElecStatus("unauthenticated");
    }
    if (res.data) {
      setFetchedDetail(res.data);
    }
    setFeedback(res.message);
  };

  const detail = detailOverride !== undefined ? detailOverride : fetchedDetail;
  const effectiveNowMs = nowMsOverride ?? clockNowMs;
  const summary = detail?.summary ?? null;
  const usageRecords = detail?.usageRecords ?? [];
  const rechargeRecords = detail?.rechargeRecords ?? [];

  const prediction = useMemo(
    () => computeElectricityPrediction(summary, effectiveNowMs),
    [summary, effectiveNowMs]
  );

  const latestDayUsageKwh = useMemo(() => {
    const latestUsage = usageRecords.find((rec) => rec.kind === "usage");
    if (!latestUsage || !Number.isFinite(latestUsage.deltaKwh)) {
      return null;
    }
    return Math.max(0, -latestUsage.deltaKwh);
  }, [usageRecords]);

  const remainingSubText = (() => {
    if (
      prediction.isExtrapolated &&
      prediction.estimatedRemainingKwh != null
    ) {
      return `离线估余 ${prediction.estimatedRemainingKwh.toFixed(1)} 度`;
    }
    if (summary?.latestReadingDate) {
      return "最新结算读数";
    }
    return "读数日期 --";
  })();

  const daysSubText = (() => {
    switch (prediction.status) {
      case "counting": {
        if ((prediction.days ?? 0) >= 1) {
          const dateLabel = prediction.depletionRelativeDateLabel;
          if (dateLabel === "今日" || dateLabel === "明日") {
            return `约${dateLabel}用完`;
          }
          return dateLabel ? `约 ${dateLabel} 用完` : "按近 7 日均耗推算";
        }
        return prediction.depletionDateTimeLabel
          ? `约 ${prediction.depletionDateTimeLabel} 用完`
          : "按近 7 日均耗推算";
      }
      case "depleted":
        return "请联网刷新核对";
      case "no_usage":
        return summary?.avgDailyKwh === 0 ? "近 7 日零耗电" : "暂无均耗数据";
      case "empty":
        return "按近 7 日估算";
    }
  })();

  const avgSubText = (() => {
    if (latestDayUsageKwh != null) {
      return `最近一日 ${latestDayUsageKwh.toFixed(2)} 度`;
    }
    if (summary?.avgDailyKwh != null) {
      return "最近 7 天日均";
    }
    return "同步后自动计算";
  })();

  return (
    <div className="electricity-detail">
      <div className="subpage-topbar">
        <button type="button" className="subpage-topbar__back" onClick={onBack}>
          <ArrowLeft size={18} strokeWidth={1.9} aria-hidden="true" />
          <span>返回功能</span>
        </button>

        <button
          type="button"
          className="btn-secondary"
          onClick={handleRefresh}
          disabled={busy}
        >
          <RefreshCw size={15} strokeWidth={1.8} aria-hidden="true" />
          <span>{busy ? "刷新中" : "刷新电费"}</span>
        </button>
      </div>

      <header className="page-header electricity-page-header">
        <div className="electricity-page-header__body">
          <div className="electricity-page-header__row">
            <h1 className="page-header__title">宿舍电费</h1>
            {summary?.roomLabel && (
              <span
                className="electricity-room-pill tabular"
                data-testid="electricity-room-pill"
              >
                {summary.roomLabel}
              </span>
            )}
          </div>
          {!summary?.roomLabel && (
            <p className="page-header__subtitle tabular">
              通过智慧门户会话自动读取校方绑定寝室
            </p>
          )}
        </div>
      </header>

      {feedback && (
        <div className="feedback-banner" role="status">
          <span>{feedback}</span>
          <button
            type="button"
            className="feedback-banner__close"
            onClick={() => setFeedback(null)}
          >
            关闭
          </button>
        </div>
      )}

      <section className="electricity-hero" aria-label="电费核心指标">
        <div className="electricity-hero__cells">
          <div
            className="electricity-hero__cell electricity-hero__cell--primary"
            data-testid="electricity-stat-remaining"
          >
            <div className="electricity-hero__top">
              <span className="electricity-hero__label">剩余电量</span>
              {summary?.latestReadingDate && (
                <span className="electricity-hero__date tabular">
                  结算 {summary.latestReadingDate}
                </span>
              )}
            </div>
            <div className="electricity-hero__primary-row">
              <div className="electricity-hero__value electricity-hero__value--lg tabular">
                {summary?.remainingKwh != null
                  ? `${summary.remainingKwh.toFixed(1)} 度`
                  : "--.- 度"}
              </div>
              <span className="electricity-hero__sub tabular">
                {remainingSubText}
              </span>
            </div>
          </div>

          <div
            className="electricity-hero__cell"
            data-testid="electricity-stat-days"
          >
            <span className="electricity-hero__label">预计可用</span>
            <div className="electricity-hero__value tabular">
              {formatElectricityCountdownText(prediction)}
            </div>
            <span className="electricity-hero__sub tabular">{daysSubText}</span>
          </div>

          <div
            className="electricity-hero__cell"
            data-testid="electricity-stat-avg"
          >
            <span className="electricity-hero__label">近 7 日均耗</span>
            <div className="electricity-hero__value tabular">
              {summary?.avgDailyKwh != null
                ? `${summary.avgDailyKwh.toFixed(2)} 度/天`
                : "--.- 度/天"}
            </div>
            <span className="electricity-hero__sub tabular">{avgSubText}</span>
          </div>
        </div>

        <div className="electricity-hero__foot tabular">
          <span>
            累计用电{" "}
            {summary?.totalUsedKwh != null
              ? `${summary.totalUsedKwh.toFixed(1)} 度`
              : "-- 度"}
            {" · "}
            累计充值{" "}
            {summary?.totalRechargedKwh != null
              ? `${summary.totalRechargedKwh.toFixed(1)} 度`
              : "-- 度"}
          </span>
        </div>
      </section>

      <div className="electricity-detail__grid">
        <div className="electricity-detail__chart-col">
          <ElectricityTrendChart
            usageRecords={usageRecords}
            avgDailyKwh={summary?.avgDailyKwh ?? null}
            hasSynced={Boolean(summary?.lastSyncedAt)}
          />
        </div>

        <section className="electricity-panel" aria-label="电费明细记录">
          <div className="electricity-panel__head">
            <h2 className="electricity-panel__title">电费记录</h2>
            <div
              className="electricity-tabs"
              role="tablist"
              aria-label="电费记录类型"
            >
              <button
                type="button"
                role="tab"
                aria-selected={recordTab === "usage"}
                className={`electricity-tabs__item ${recordTab === "usage" ? "is-active" : ""}`}
                onClick={() => setRecordTab("usage")}
                data-testid="electricity-tab-usage"
              >
                用电与度数
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={recordTab === "recharge"}
                className={`electricity-tabs__item ${recordTab === "recharge" ? "is-active" : ""}`}
                onClick={() => setRecordTab("recharge")}
                data-testid="electricity-tab-recharge"
              >
                人民币充值
              </button>
            </div>
          </div>

          {recordTab === "usage" ? (
            usageRecords.length === 0 ? (
              <div className="electricity-empty">
                <p className="electricity-empty__title">暂无用电与度数记录</p>
                <p className="electricity-empty__desc">
                  {summary?.lastSyncedAt
                    ? "已完成电费同步，当前寝室暂无近期每日用电记录。"
                    : elecStatus === "authenticated"
                      ? "电费会话已就绪，点击下方刷新即可拉取每日用电与剩余电量。"
                      : "同步电费用电接口后，此处按天展示每日用电（度）、当日充值度数与结算剩余电量。"}
                </p>
                {summary?.lastSyncedAt || elecStatus === "authenticated" ? (
                  <button
                    type="button"
                    className="btn-secondary"
                    disabled={busy}
                    onClick={handleRefresh}
                  >
                    立即刷新电费
                  </button>
                ) : (
                  <button
                    type="button"
                    className="btn-secondary"
                    onClick={onOpenAccountCenter}
                  >
                    前往个人中心授权
                  </button>
                )}
              </div>
            ) : (
              <ul className="electricity-records">
                {usageRecords.map((rec) => (
                  <li key={rec.id} className="electricity-records__item">
                    <div>
                      <div className="electricity-records__kind">
                        {rec.kind === "recharge" ? "度数充值" : "日常用电"}
                      </div>
                      <div className="electricity-records__time tabular">
                        {rec.date}
                      </div>
                    </div>
                    <div className="electricity-records__right tabular">
                      <span className="electricity-records__delta">
                        {rec.deltaKwh > 0
                          ? `+${rec.deltaKwh.toFixed(2)}`
                          : rec.deltaKwh.toFixed(2)}{" "}
                        度
                      </span>
                      <span className="electricity-records__balance">
                        余 {rec.balanceAfterKwh.toFixed(2)} 度
                      </span>
                    </div>
                  </li>
                ))}
              </ul>
            )
          ) : rechargeRecords.length === 0 ? (
            <div className="electricity-empty">
              <p className="electricity-empty__title">暂无人民币充值记录</p>
              <p className="electricity-empty__desc">
                充值接口返回独立的人民币金额与传输状态，不与按日用电度数强行合并。
              </p>
            </div>
          ) : (
            <ul className="electricity-records">
              {rechargeRecords.map((rec) => (
                <li key={rec.id} className="electricity-records__item">
                  <div>
                    <div className="electricity-records__kind">
                      {rec.room}
                      <span className="electricity-records__status">
                        {rec.status === "completed" || rec.status === "y"
                          ? "已完成"
                          : "待传输"}
                      </span>
                    </div>
                    <div className="electricity-records__time tabular">
                      {rec.timestamp}
                    </div>
                  </div>
                  <div className="electricity-records__delta tabular">
                    {rec.amountCny >= 0
                      ? `+¥ ${rec.amountCny.toFixed(2)}`
                      : `-¥ ${Math.abs(rec.amountCny).toFixed(2)}`}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>

      <p className="electricity-footnote">
        电费数据由电控服务按天结算，并非实时读数。
      </p>
    </div>
  );
}
