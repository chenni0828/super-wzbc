import {
  formatAnnouncementRelativeTime,
  formatBeijingDateTime,
} from "./types";

interface AnnouncementContentViewProps {
  title: string;
  body: string;
  important: boolean;
  publishedAt: string | null;
  endsAt: string | null;
  /** 定时发布预演或管理端预览时可传入自定义时间标签 */
  timeLabel?: string;
  adminPreview?: boolean;
  nowMs?: number;
}

/**
 * 公告详情纯文本安全渲染组件（用户端详情与管理端预览共用）：
 * - 按「徽标 -> 主标题 -> 紧凑元信息条 -> 分段纯文本正文」自然动线排版；
 * - 正文严格按纯文本 React 节点渲染，按空行拆段并保留段内换行，绝不使用 dangerouslySetInnerHTML；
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
  nowMs,
}: AnnouncementContentViewProps) {
  const fullPublished = publishedAt
    ? formatBeijingDateTime(publishedAt, { includeYear: true })
    : "";
  const relativePublished = publishedAt
    ? formatAnnouncementRelativeTime(publishedAt, nowMs)
    : "";
  const fullEnds = endsAt
    ? formatBeijingDateTime(endsAt, { includeYear: true })
    : "";
  const relativeEnds = endsAt
    ? formatAnnouncementRelativeTime(endsAt, nowMs)
    : "";

  const normalizedBody = body.replace(/\r\n?/g, "\n").trim();
  const paragraphs = normalizedBody
    ? normalizedBody.split(/\n{2,}/).filter((chunk) => chunk.length > 0)
    : [];

  const hasMeta = Boolean(timeLabel || relativePublished || relativeEnds);
  const showTimezoneNote =
    Boolean(relativePublished || relativeEnds) &&
    !(timeLabel && timeLabel.includes("北京时间"));

  return (
    <article className="ann-detail">
      {adminPreview && (
        <div className="ann-preview-banner" role="note">
          仅管理员可见 · 预览不会发布、不会写入数据库，也不会触发用户提醒
        </div>
      )}

      <header className="ann-detail__header">
        <div className="ann-detail__badge-row">
          <span
            className={`ann-badge ${important ? "ann-badge--important" : "ann-badge--normal"}`}
          >
            {important ? "重要公告" : "普通公告"}
          </span>
          {showTimezoneNote && (
            <span className="ann-detail__tz">北京时间</span>
          )}
        </div>

        <h3 className="ann-detail__title">{title || "（未填写标题）"}</h3>

        {hasMeta && (
          <div className="ann-detail__meta">
            {(timeLabel || relativePublished) && (
              <span
                className="ann-detail__meta-item tabular"
                title={fullPublished ? `发布于 ${fullPublished}（北京时间）` : undefined}
              >
                {timeLabel ?? `发布于 ${relativePublished}`}
              </span>
            )}
            {relativeEnds && (
              <span
                className="ann-detail__meta-item ann-detail__meta-item--ends tabular"
                title={fullEnds ? `展示截止于 ${fullEnds}（北京时间）` : undefined}
              >
                截止 {relativeEnds}
              </span>
            )}
          </div>
        )}
      </header>

      <div className="ann-detail__body">
        {paragraphs.length === 0 ? (
          <p className="ann-detail__para ann-detail__para--empty">（未填写正文）</p>
        ) : (
          paragraphs.map((para, idx) => (
            <p key={idx} className="ann-detail__para">
              {para}
            </p>
          ))
        )}
      </div>
    </article>
  );
}
