export interface ReleaseNotesListItem {
  text: string;
  sha: string | null;
}

export type ReleaseNotesBlock =
  | { kind: "heading"; text: string }
  | { kind: "list"; items: ReleaseNotesListItem[] }
  | { kind: "changelog"; label: string; value: string }
  | { kind: "paragraph"; text: string };

const HEADING_RE = /^#{1,6}\s+(.+)$/;
const BULLET_RE = /^[-*•]\s+(.+)$/;
const TRAILING_SHA_RE = /^(.*?)\s*\(([0-9a-f]{7,40})\)$/i;
const CHANGELOG_RE = /^\*{0,2}(Full Changelog)\*{0,2}:\s*(.+)$/i;

/**
 * 将 GitHub Release / CrabNebula 风格的多行更新日志解析为结构化块，
 * 便于弹窗内按分组标题、提交列表、短 SHA 与 Full Changelog 整洁渲染并防止长文本溢出。
 */
export function parseReleaseNotes(raw: string | null): ReleaseNotesBlock[] {
  if (!raw) return [];

  const normalized = raw.replace(/\r\n/g, "\n").trim();
  if (!normalized) return [];

  const blocks: ReleaseNotesBlock[] = [];
  let pendingList: ReleaseNotesListItem[] | null = null;

  const flushList = () => {
    if (pendingList && pendingList.length > 0) {
      blocks.push({ kind: "list", items: pendingList });
    }
    pendingList = null;
  };

  for (const rawLine of normalized.split("\n")) {
    const line = rawLine.trim();
    if (!line) {
      flushList();
      continue;
    }

    const headingMatch = HEADING_RE.exec(line);
    if (headingMatch) {
      flushList();
      blocks.push({ kind: "heading", text: headingMatch[1].trim() });
      continue;
    }

    const bulletMatch = BULLET_RE.exec(line);
    if (bulletMatch) {
      const content = bulletMatch[1].trim();
      const shaMatch = TRAILING_SHA_RE.exec(content);
      const item: ReleaseNotesListItem = shaMatch
        ? { text: shaMatch[1].trim(), sha: shaMatch[2] }
        : { text: content, sha: null };
      if (!pendingList) {
        pendingList = [];
      }
      pendingList.push(item);
      continue;
    }

    const changelogMatch = CHANGELOG_RE.exec(line);
    if (changelogMatch) {
      flushList();
      blocks.push({
        kind: "changelog",
        label: changelogMatch[1],
        value: changelogMatch[2].trim(),
      });
      continue;
    }

    flushList();
    blocks.push({ kind: "paragraph", text: line });
  }

  flushList();
  return blocks;
}
