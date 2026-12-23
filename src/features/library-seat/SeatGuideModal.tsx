import { Bell, MapPin, X } from "lucide-react";
import { SCHOOL_MANIFEST } from "../../platform/schoolConfig";
import { useViewportMode } from "../../platform/viewport";
import { ModalSheet } from "../../shared/ModalSheet";

interface SeatGuideModalProps {
  open: boolean;
  onClose: () => void;
}

const CHECKIN_SPOTS: readonly { building: string; location: string }[] = [
  { building: "图书馆", location: "图书馆一楼大厅" },
  { building: "博闻楼", location: "博闻楼 3 楼出 1、2 号电梯右转" },
  { building: "经世楼", location: "经世楼 2 楼 212 教室" },
];

const CORE_FACTS: readonly { value: string; label: string }[] = [
  { value: "07:00 ~ 21:00", label: "每日预约与考勤时段" },
  { value: "每日 1 次", label: "成功预约上限（失败不算）" },
  { value: "22 / 30 天", label: "周期出勤达标自动续期" },
  { value: "累计 9 天", label: "缺勤即刻自动取消资格" },
];

export function SeatGuideModal({ open, onClose }: SeatGuideModalProps) {
  const viewport = useViewportMode();

  return (
    <ModalSheet
      open={open}
      onClose={onClose}
      variant={viewport === "mobile" ? "sheet" : "dialog"}
      panelClassName="seat-guide-modal"
      labelledBy="seat-guide-modal-title"
      panelTestId="library-seat-guide-modal"
    >
      <div className="shared-modal__head">
        <div className="shared-modal__head-text">
          <h3 id="seat-guide-modal-title" className="shared-modal__title">
            公告与使用指南
          </h3>
          <p className="shared-modal__subtitle">
            {SCHOOL_MANIFEST.librarySeat?.guideTitle ?? `${SCHOOL_MANIFEST.schoolName}图书馆固定专有座位 · 使用指南`}
          </p>
        </div>
        <button
          type="button"
          className="shared-modal__close"
          onClick={onClose}
          aria-label="关闭公告与使用指南"
        >
          <X size={18} strokeWidth={1.9} aria-hidden="true" />
        </button>
      </div>

      <div className="shared-modal__scroll seat-guide-modal__body">
        <section className="seat-guide-notice" aria-label="重要提醒">
          <div className="seat-guide-notice__head">
            <Bell size={14} strokeWidth={2} aria-hidden="true" />
            <strong>重要提醒</strong>
          </div>
          <ol className="seat-guide-notice__list">
            <li>
              开放调整通知：博闻楼 B321（G(B321)、G3 区域）断电时间调整为次日 0 点。
            </li>
            <li>
              签到需要在各自预约座位的对应区域扫码打卡，跨区域将无法签到。
            </li>
          </ol>
        </section>

        <div className="seat-guide-facts" aria-label="核心规则摘要">
          {CORE_FACTS.map((fact) => (
            <div key={fact.label} className="seat-guide-fact">
              <strong className="seat-guide-fact__value tabular">
                {fact.value}
              </strong>
              <span className="seat-guide-fact__label">{fact.label}</span>
            </div>
          ))}
        </div>

        <section className="seat-guide-section">
          <h4 className="seat-guide-section__title">
            <MapPin size={14} strokeWidth={2} aria-hidden="true" />
            <span>考勤二维码所在地（跨区域无法签到）</span>
          </h4>
          <dl className="seat-guide-spots">
            {CHECKIN_SPOTS.map((spot) => (
              <div key={spot.building} className="seat-guide-spots__row">
                <dt>{spot.building}</dt>
                <dd>{spot.location}</dd>
              </div>
            ))}
          </dl>
        </section>

        <section className="seat-guide-section">
          <h4 className="seat-guide-section__title">预约与使用期限</h4>
          <ul className="seat-guide-list">
            <li>
              每日预约及考勤开放时段为 <strong className="tabular">07:00 ~ 21:00</strong>；每日限制仅能成功预约 1 次（预约失败不算）。
            </li>
            <li>自己当天主动取消的座位，当天无法再次预约该座位。</li>
            <li>
              一次预约使用周期为 <strong className="tabular">30 天</strong>（节假日也计算考勤），出勤满 <strong className="tabular">22 天</strong> 自动续期至学期末；放假期间统一重新申请下学期资格（具体时间另行通知）。
            </li>
          </ul>
        </section>

        <section className="seat-guide-section">
          <h4 className="seat-guide-section__title">考勤与取消条件</h4>
          <ul className="seat-guide-list">
            <li>
              自预约登记成功之日起统计考勤；每天仅需现场扫码签到 1 次，暂不用签退。
            </li>
            <li>
              使用周期内缺勤累计达 <strong className="tabular">9 天</strong>，系统即刻自动取消座位使用资格（不接受任何理由保留资格申请）。
            </li>
            <li>
              擅自撕毁座位标签、影响他人正常使用者，取消本学期固定预约资格。
            </li>
          </ul>
        </section>

        <section className="seat-guide-section">
          <h4 className="seat-guide-section__title">学习资料管理与反馈</h4>
          <ul className="seat-guide-list">
            <li>
              电脑、手机、耳机等贵重物品离开时请及时带走；自行退出或被取消资格后请尽早带走个人资料，工作人员将定期清理未带走资料。
            </li>
            <li>
              如在使用中遇到系统问题，请反馈图书馆：
              <span className="tabular">
                {SCHOOL_MANIFEST.librarySeat?.supportEmail ?? SCHOOL_MANIFEST.supportEmail ?? "学校图书馆技术支持"}
              </span>
              。本应用不提供任何远程代签到功能。
            </li>
          </ul>
        </section>
      </div>

      <div className="shared-modal__actions seat-guide-modal__actions">
        <button
          type="button"
          className="btn-primary seat-guide-modal__confirm"
          onClick={onClose}
          data-testid="seat-guide-modal-confirm"
        >
          我知道了
        </button>
      </div>
    </ModalSheet>
  );
}
