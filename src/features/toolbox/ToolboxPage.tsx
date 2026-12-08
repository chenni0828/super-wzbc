import {
  CalendarCog,
  ChevronRight,
  ClipboardCheck,
  ListChecks,
  Zap,
} from "lucide-react";
import type { ToolboxFeatureId } from "../../app/navigation";
import { ElectricityDetailPage } from "../electricity";
import { ExamsDetailPage } from "../exams";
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

function renderFeatureIcon(id: ToolboxFeatureId) {
  switch (id) {
    case "schedule-editor":
      return <CalendarCog size={20} strokeWidth={1.8} aria-hidden="true" />;
    case "exams":
      return <ClipboardCheck size={20} strokeWidth={1.8} aria-hidden="true" />;
    case "electricity":
      return <Zap size={20} strokeWidth={1.8} aria-hidden="true" />;
    case "tasks":
      return <ListChecks size={20} strokeWidth={1.8} aria-hidden="true" />;
  }
}

export function ToolboxPage({
  activeFeature,
  dataRevision = 0,
  onSelectFeature,
  onOpenAccountCenter,
}: ToolboxPageProps) {
  if (activeFeature === "schedule-editor") {
    return (
      <ScheduleEditorPage
        onBack={() => onSelectFeature(null)}
        onOpenAccountCenter={onOpenAccountCenter}
      />
    );
  }

  if (activeFeature === "exams") {
    return (
      <ExamsDetailPage
        refreshKey={dataRevision}
        onBack={() => onSelectFeature(null)}
        onOpenAccountCenter={onOpenAccountCenter}
      />
    );
  }

  if (activeFeature === "electricity") {
    return (
      <ElectricityDetailPage
        refreshKey={dataRevision}
        onBack={() => onSelectFeature(null)}
        onOpenAccountCenter={onOpenAccountCenter}
      />
    );
  }

  if (activeFeature === "tasks") {
    return (
      <TasksDetailPage
        refreshKey={dataRevision}
        onBack={() => onSelectFeature(null)}
        onOpenAccountCenter={onOpenAccountCenter}
      />
    );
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
            <div className="toolbox-tile__top">
              <span className="toolbox-tile__icon">
                {renderFeatureIcon(item.id)}
              </span>
              <span className="toolbox-tile__source">{item.sourceLabel}</span>
            </div>

            <div className="toolbox-tile__body">
              <h2 className="toolbox-tile__title">{item.title}</h2>
              <p className="toolbox-tile__desc">{item.description}</p>
            </div>

            <div className="toolbox-tile__foot">
              <span>进入详情</span>
              <ChevronRight size={15} strokeWidth={1.8} aria-hidden="true" />
            </div>
          </button>
        ))}
      </section>

      <p className="toolbox-extensible-note">
        后续新增校园模块（如成绩查询、空教室等）将通过功能注册表无缝接入此网格。
      </p>
    </div>
  );
}
