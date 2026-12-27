import type { ReactNode } from "react";
import {
  Armchair,
  BookOpen,
  ClipboardCheck,
  Hourglass,
  LibraryBig,
  ListChecks,
  Zap,
} from "lucide-react";
import type { ToolboxFeatureId } from "../../app/navigation";

interface ToolboxIconOptions {
  size?: number;
  strokeWidth?: number;
}

/**
 * 全站唯一的功能图标渲染表，供「功能」列表、主导航栏及导航管理器共享。
 */
export function renderToolboxFeatureIcon(
  id: ToolboxFeatureId,
  options: ToolboxIconOptions = {}
): ReactNode {
  const size = options.size ?? 18;
  const strokeWidth = options.strokeWidth ?? 1.8;

  switch (id) {
    case "courses":
    case "schedule-editor":
      return <BookOpen size={size} strokeWidth={strokeWidth} aria-hidden="true" />;
    case "exams":
      return (
        <ClipboardCheck size={size} strokeWidth={strokeWidth} aria-hidden="true" />
      );
    case "electricity":
      return <Zap size={size} strokeWidth={strokeWidth} aria-hidden="true" />;
    case "library-seat":
      return <Armchair size={size} strokeWidth={strokeWidth} aria-hidden="true" />;
    case "tasks":
      return <ListChecks size={size} strokeWidth={strokeWidth} aria-hidden="true" />;
    case "question-bank":
      return <LibraryBig size={size} strokeWidth={strokeWidth} aria-hidden="true" />;
    case "countdown":
      return <Hourglass size={size} strokeWidth={strokeWidth} aria-hidden="true" />;
  }
}
