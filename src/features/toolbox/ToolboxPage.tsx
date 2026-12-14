import type { ReactNode } from "react";
import {
  Armchair,
  CalendarCog,
  ChevronRight,
  ClipboardCheck,
  ListChecks,
  Zap,
} from "lucide-react";
import type { ToolboxFeatureId } from "../../app/navigation";
import { ElectricityDetailPage } from "../electricity";
import { ExamsDetailPage } from "../exams";
import { LibrarySeatDetailPage } from "../library-seat";
import { ScheduleEditorPage } from "../schedule";
import { TasksDetailPage } from "../tasks";
import { TOOLBOX_FEATURES } from "./registry";
import "./ToolboxPage.css";

interface ToolboxPageProps {
  activeFeature: ToolboxFeatureId | null;
  dataRevision?: number;
  onSelectFeature: (feature: ToolboxFeatureId | null) => void;
  onOpenAccountCenter: () => void;
}

interface ToolboxFeatureBinding {
  renderIcon: () => ReactNode;
  renderPage: (ctx: {
    dataRevision: number;
    onBack: () => void;
    onOpenAccountCenter: () => void;
  }) => ReactNode;
}

const TOOLBOX_FEATURE_BINDINGS: Record<ToolboxFeatureId, ToolboxFeatureBinding> = {
  "schedule-editor": {
    renderIcon: () => (
      <CalendarCog size={20} strokeWidth={1.8} aria-hidden="true" />
    ),
    renderPage: ({ dataRevision, onBack, onOpenAccountCenter }) => (
      <ScheduleEditorPage
        refreshKey={dataRevision}
        onBack={onBack}
        onOpenAccountCenter={onOpenAccountCenter}
      />
    ),
  },
  exams: {
    renderIcon: () => (
      <ClipboardCheck size={20} strokeWidth={1.8} aria-hidden="true" />
    ),
    renderPage: ({ dataRevision, onBack, onOpenAccountCenter }) => (
      <ExamsDetailPage
        refreshKey={dataRevision}
        onBack={onBack}
        onOpenAccountCenter={onOpenAccountCenter}
      />
    ),
  },
  electricity: {
    renderIcon: () => <Zap size={20} strokeWidth={1.8} aria-hidden="true" />,
    renderPage: ({ dataRevision, onBack, onOpenAccountCenter }) => (
      <ElectricityDetailPage
        refreshKey={dataRevision}
        onBack={onBack}
        onOpenAccountCenter={onOpenAccountCenter}
      />
    ),
  },
  "library-seat": {
    renderIcon: () => (
      <Armchair size={20} strokeWidth={1.8} aria-hidden="true" />
    ),
    renderPage: ({ dataRevision, onBack, onOpenAccountCenter }) => (
      <LibrarySeatDetailPage
        refreshKey={dataRevision}
        onBack={onBack}
        onOpenAccountCenter={onOpenAccountCenter}
      />
    ),
  },
  tasks: {
    renderIcon: () => (
      <ListChecks size={20} strokeWidth={1.8} aria-hidden="true" />
    ),
    renderPage: ({ dataRevision, onBack, onOpenAccountCenter }) => (
      <TasksDetailPage
        refreshKey={dataRevision}
        onBack={onBack}
        onOpenAccountCenter={onOpenAccountCenter}
      />
    ),
  },
};

export function ToolboxPage({
  activeFeature,
  dataRevision = 0,
  onSelectFeature,
  onOpenAccountCenter,
}: ToolboxPageProps) {
  if (activeFeature) {
    const binding = TOOLBOX_FEATURE_BINDINGS[activeFeature];
    if (binding) {
      return (
        <>
          {binding.renderPage({
            dataRevision,
            onBack: () => onSelectFeature(null),
            onOpenAccountCenter,
          })}
        </>
      );
    }
  }

  return (
    <div className="toolbox-page">
      <header className="page-header">
        <div>
          <h1 className="page-header__title">功能</h1>
          <p className="page-header__subtitle">
            校园工具集合，按模块独立维护并随时进入对应详情页
          </p>
        </div>
      </header>

      <section className="toolbox-grid" aria-label="功能箱模块列表">
        {TOOLBOX_FEATURES.map((item) => (
          <button
            key={item.id}
            type="button"
            className="toolbox-tile"
            data-testid={`toolbox-tile-${item.id}`}
            onClick={() => onSelectFeature(item.id)}
          >
            <span className="toolbox-tile__top">
              <span className="toolbox-tile__icon">
                {TOOLBOX_FEATURE_BINDINGS[item.id].renderIcon()}
              </span>
              <span className="toolbox-tile__source">{item.sourceLabel}</span>
            </span>

            <span className="toolbox-tile__body">
              <span className="toolbox-tile__title">{item.title}</span>
              <span className="toolbox-tile__desc">{item.description}</span>
            </span>

            <span className="toolbox-tile__foot">
              <span>进入详情</span>
              <ChevronRight size={15} strokeWidth={1.8} aria-hidden="true" />
            </span>
          </button>
        ))}
      </section>

      <p className="toolbox-extensible-note">
        后续新增校园模块（如成绩查询、空教室等）将通过功能注册表无缝接入此网格。
      </p>
    </div>
  );
}
