import { useEffect, useMemo, useState, type FormEvent } from "react";
import { ArrowLeft, RefreshCw } from "lucide-react";
import { listAccountStates } from "../account/api";
import type { AccountConnectionStatus } from "../account/types";
import {
  getElectricityDetail,
  refreshElectricity,
  saveElectricityPreferences,
} from "./api";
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
}

type RecordTab = "usage" | "recharge";

export function ElectricityDetailPage({
  refreshKey = 0,
  onBack,
  onOpenAccountCenter,
}: ElectricityDetailPageProps) {
  const [detail, setDetail] = useState<ElectricityDetail | null>(null);
  const [elecStatus, setElecStatus] =
    useState<AccountConnectionStatus>("unauthenticated");
  const [recordTab, setRecordTab] = useState<RecordTab>("usage");
  const [alias, setAlias] = useState("");
  const [tariffText, setTariffText] = useState("");
  const [feedback, setFeedback] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    const syncClock = () => setNowMs(Date.now());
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
  }, []);

  useEffect(() => {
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
  }, [refreshKey]);

  useEffect(() => {
    let active = true;
    void getElectricityDetail().then((res) => {
      if (!active) return;
      setDetail(res.data);
      if (res.data?.summary.customRoomAlias) {
        setAlias(res.data.summary.customRoomAlias);
      }
      if (res.data?.summary.tariffCnyPerKwh != null) {
        setTariffText(String(res.data.summary.tariffCnyPerKwh));
      }
    });
    return () => {
      active = false;
    };
  }, [refreshKey]);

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
      setDetail(res.data);
    }
    setFeedback(res.message);
  };

  const handleSavePreferences = async (event: FormEvent) => {
    event.preventDefault();
    const trimmedTariff = tariffText.trim();
    let parsedTariff: number | null = null;
    if (trimmedTariff !== "") {
      parsedTariff = Number(trimmedTariff);
      if (!Number.isFinite(parsedTariff) || parsedTariff <= 0 || parsedTariff > 10) {
        setFeedback("参考电价需为大于 0 且不超过 10 的数字（留空则不估算人民币余额）。");
        return;
      }
    }

    setBusy(true);
    const res = await saveElectricityPreferences({
      customRoomAlias: alias.trim() || null,
      tariffCnyPerKwh: parsedTariff,
    });
    setBusy(false);
    if (res.data) {
      setDetail((prev) =>
        prev
          ? { ...prev, summary: res.data! }
          : { summary: res.data!, usageRecords: [], rechargeRecords: [] }
      );
    }
    setFeedback(res.message);
  };

  const summary = detail?.summary ?? null;
  const usageRecords = detail?.usageRecords ?? [];
  const rechargeRecords = detail?.rechargeRecords ?? [];

  const prediction = useMemo(
    () => computeElectricityPrediction(summary, nowMs),
    [summary, nowMs]
  );

  const estimatedCny =
    summary?.remainingKwh != null && summary?.tariffCnyPerKwh != null
      ? (summary.remainingKwh * summary.tariffCnyPerKwh).toFixed(2)
      : null;

  const remainingSubText = (() => {
    if (
      prediction.isExtrapolated &&
      prediction.estimatedRemainingKwh != null
    ) {
      const estPart = `离线估余 ${prediction.estimatedRemainingKwh.toFixed(1)} 度`;
      if (estimatedCny != null) {
        return `${estPart} · 结算约 ¥ ${estimatedCny}`;
      }
      return summary?.latestReadingDate
        ? `结算 ${summary.latestReadingDate} · ${estPart}`
        : estPart;
    }
    if (estimatedCny != null) {
      return `按自定义电价约 ¥ ${estimatedCny}`;
    }
    if (summary?.latestReadingDate) {
      return `结算日期 ${summary.latestReadingDate}`;
    }
    return "读数日期 --";
  })();

  const daysSubText = (() => {
    switch (prediction.status) {
      case "counting": {
        if ((prediction.days ?? 0) >= 1) {
          const dateLabel = prediction.depletionRelativeDateLabel;
          const dateSegment =
            dateLabel === "今日" || dateLabel === "明日"
              ? `约${dateLabel}用完`
              : dateLabel
                ? `约 ${dateLabel} 用完`
                : null;
          return dateSegment
            ? `${dateSegment} · 按近 7 日均耗离线推算`
            : "按最近 7 天日均用电离线推算";
        }
        return prediction.depletionDateTimeLabel
          ? `约 ${prediction.depletionDateTimeLabel} 用完 · 按近 7 日均耗离线推算`
          : "按最近 7 天日均用电离线推算";
      }
      case "depleted":
        return "按近 7 日均耗推算已耗尽，请联网核对";
      case "no_usage":
        return summary?.avgDailyKwh === 0
          ? "近 7 日零耗电，暂无法估算耗尽时间"
          : "暂无足够近 7 日用电数据";
      case "empty":
        return "按最近 7 天日均用电估算";
    }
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

      <header className="page-header">
        <div>
          <h1 className="page-header__title">宿舍电费</h1>
          <p className="page-header__subtitle tabular">
            {summary?.roomLabel
              ? `系统绑定房间 ${summary.roomLabel}${summary.customRoomAlias ? `（备注：${summary.customRoomAlias}）` : ""}`
              : "房间 --，通过智慧门户会话自动读取校方绑定寝室"}
          </p>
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

      <section className="electricity-summary-grid" aria-label="电费核心指标">
        <div className="electricity-stat-box" data-testid="electricity-stat-remaining">
          <span className="electricity-stat-box__label">剩余电量</span>
          <div className="electricity-stat-box__value tabular">
            {summary?.remainingKwh != null
              ? `${summary.remainingKwh.toFixed(1)} 度`
              : "--.- 度"}
          </div>
          <span className="electricity-stat-box__sub tabular">
            {remainingSubText}
          </span>
        </div>

        <div className="electricity-stat-box" data-testid="electricity-stat-avg">
          <span className="electricity-stat-box__label">近 7 日均耗</span>
          <div className="electricity-stat-box__value tabular">
            {summary?.avgDailyKwh != null
              ? `${summary.avgDailyKwh.toFixed(2)} 度/天`
              : "--.- 度/天"}
          </div>
          <span className="electricity-stat-box__sub tabular">
            累计用电{" "}
            {summary?.totalUsedKwh != null
              ? `${summary.totalUsedKwh.toFixed(1)} 度`
              : "-- 度"}
            {" / "}
            累计充值{" "}
            {summary?.totalRechargedKwh != null
              ? `${summary.totalRechargedKwh.toFixed(1)} 度`
              : "-- 度"}
          </span>
        </div>

        <div className="electricity-stat-box" data-testid="electricity-stat-days">
          <span className="electricity-stat-box__label">预计可用</span>
          <div className="electricity-stat-box__value tabular">
            {formatElectricityCountdownText(prediction)}
          </div>
          <span className="electricity-stat-box__sub tabular">
            {daysSubText}
          </span>
        </div>
      </section>

      <div className="electricity-detail__grid">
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

        <section className="electricity-panel" aria-label="寝室信息与本地换算">
          <h2 className="electricity-panel__title">房间与显示偏好</h2>

          <div className="electricity-readonly-room">
            <span className="electricity-readonly-room__label">
              系统绑定寝室（只读）
            </span>
            <strong className="electricity-readonly-room__value tabular">
              {summary?.roomLabel ?? "--"}
            </strong>
            <span className="electricity-readonly-room__hint">
              实际查询以校方账号绑定房间 dorm 为准，无需手工填写楼栋与寝室号。
            </span>
          </div>

          <form className="electricity-form" onSubmit={handleSavePreferences}>
            <label className="electricity-form__field">
              <span className="electricity-form__label">本地备注名（选填）</span>
              <input
                type="text"
                className="electricity-form__input"
                placeholder="例如 北区 3 栋 402（仅作本地显示别名）"
                value={alias}
                onChange={(e) => setAlias(e.target.value)}
              />
            </label>

            <label className="electricity-form__field">
              <span className="electricity-form__label">
                参考电价（元/度，选填）
              </span>
              <input
                type="number"
                step="0.001"
                min="0"
                max="10"
                className="electricity-form__input tabular"
                placeholder="接口不提供人民币余额，留空则不换算"
                value={tariffText}
                onChange={(e) => setTariffText(e.target.value)}
              />
            </label>

            <div>
              <button type="submit" className="btn-primary" disabled={busy}>
                保存本地偏好
              </button>
            </div>
          </form>

          <p className="electricity-footnote">
            电费数据由电控服务按天结算，并非实时读数。
          </p>
        </section>
      </div>
    </div>
  );
}
