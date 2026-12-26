import { formatBeijingDateTime } from "./types";

interface AnnouncementContentViewProps {
  title: string;
  body: string;
  important: boolean;
  publishedAt: string | null;
  endsAt: string | null;
  /** 定时发布预演或管理端预览时可传入自定义时间标签 */
  timeLabel?: string;
  adminPreview?: boolean;
}

/**
 * 公告详情纯文本安全渲染组件（用户端详情与管理端预览共用）：
 * - 正文按纯文本渲染，保留内部换行，绝不使用 dangerouslySetInnerHTML；
 * - 重要/普通均有明确文字标签，不单靠颜色表达。
 */
export function AnnouncementContentView({
  title,
  body,
  important,
  publishedAt,
  endsAt,
  timeLabel,
  adminPreview = false,
}: AnnouncementContentViewProps) {
  const publishedText = publishedAt
    ? formatBeijingDateTime(publishedAt, { includeYear: true })
    : "";
  const endsText = endsAt
    ? formatBeijingDateTime(endsAt, { includeYear: true })
    : "";

  return (
    <article className="ann-detail">
      {adminPreview && (
        <div className="ann-preview-banner" role="note">
          仅管理员可见 · 预览不会发布、不会写入数据库，也不会触发用户提醒
        </div>
      )}

      <div className="ann-detail__meta-row">
        <span
          className={`ann-badge ${important ? "ann-badge--important" : "ann-badge--normal"}`}
        >
          {important ? "重要公告" : "普通公告"}
        </span>
        {(timeLabel || publishedText) && (
          <span className="ann-detail__time tabular">
            {timeLabel ?? `发布于 ${publishedText}（北京时间）`}
          </span>
        )}
      </div>

      <h3 className="ann-detail__title">{title || "（未填写标题）"}</h3>

      {endsText && (
        <p className="ann-detail__ends tabular">
          展示截止：{endsText}（北京时间）
        </p>
      )}

      <div className="ann-detail__body">{body || "（未填写正文）"}</div>
    </article>
  );
}
