import type { ReactNode } from "react";
import {
  Armchair,
  BookOpen,
  ChevronRight,
  ClipboardCheck,
  Hourglass,
  LibraryBig,
  ListChecks,
  Zap,
} from "lucide-react";
import type { ToolboxFeatureId } from "../../app/navigation";
import { CountdownDetailPage } from "../countdown";
import { ElectricityDetailPage } from "../electricity";
import { ExamsDetailPage } from "../exams";
import { LibrarySeatDetailPage } from "../library-seat";
import { QuestionBankPage } from "../question-bank";
import { CourseManagerPage, useScheduleHeaderMeta } from "../schedule";
import { TasksDetailPage } from "../tasks";
import {
  TOOLBOX_FEATURES,
  TOOLBOX_GROUPS,
  type ToolboxFeatureDescriptor,
} from "./registry";
import "./ToolboxPage.css";

interface ToolboxPageProps {
  activeFeature: ToolboxFeatureId | null;
  dataRevision?: number;
  initialQuestionBankId?: string | null;
  onSelectFeature: (feature: ToolboxFeatureId | null) => void;
  onOpenAccountCenter: () => void;
}

interface ToolboxFeatureBinding {
  renderIcon: () => ReactNode;
  renderPage: (ctx: {
    dataRevision: number;
    initialQuestionBankId?: string | null;
    onBack: () => void;
    onOpenAccountCenter: () => void;
  }) => ReactNode;
}

const TOOLBOX_FEATURE_BINDINGS: Record<ToolboxFeatureId, ToolboxFeatureBinding> = {
  courses: {
    renderIcon: () => (
      <BookOpen size={18} strokeWidth={1.8} aria-hidden="true" />
    ),
    renderPage: ({ dataRevision, onBack, onOpenAccountCenter }) => (
      <CourseManagerPage
        initialTab="courses"
        refreshKey={dataRevision}
        onBack={onBack}
        onOpenAccountCenter={onOpenAccountCenter}
      />
    ),
  },
  "schedule-editor": {
    // 作为首页课表直达「课表设置」页签的深度路由别名，不在功能总览中单独展示
    renderIcon: () => (
      <BookOpen size={18} strokeWidth={1.8} aria-hidden="true" />
    ),
    renderPage: ({ dataRevision, onBack, onOpenAccountCenter }) => (
      <CourseManagerPage
        initialTab="settings"
        refreshKey={dataRevision}
        onBack={onBack}
        onOpenAccountCenter={onOpenAccountCenter}
      />
    ),
  },
  exams: {
    renderIcon: () => (
      <ClipboardCheck size={18} strokeWidth={1.8} aria-hidden="true" />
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
    renderIcon: () => <Zap size={18} strokeWidth={1.8} aria-hidden="true" />,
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
      <Armchair size={18} strokeWidth={1.8} aria-hidden="true" />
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
      <ListChecks size={18} strokeWidth={1.8} aria-hidden="true" />
    ),
    renderPage: ({ dataRevision, onBack, onOpenAccountCenter }) => (
      <TasksDetailPage
        refreshKey={dataRevision}
        onBack={onBack}
        onOpenAccountCenter={onOpenAccountCenter}
      />
    ),
  },
  "question-bank": {
    renderIcon: () => (
      <LibraryBig size={18} strokeWidth={1.8} aria-hidden="true" />
    ),
    renderPage: ({ dataRevision, initialQuestionBankId, onBack }) => (
      <QuestionBankPage
        refreshKey={dataRevision}
        initialBankId={initialQuestionBankId}
        onBack={onBack}
      />
    ),
  },
  countdown: {
    renderIcon: () => (
      <Hourglass size={18} strokeWidth={1.8} aria-hidden="true" />
    ),
    renderPage: ({ dataRevision, onBack }) => (
      <CountdownDetailPage refreshKey={dataRevision} onBack={onBack} />
    ),
  },
};

function ToolboxEntryRow({
  item,
  dataRevision,
  onSelect,
}: {
  item: ToolboxFeatureDescriptor;
  dataRevision: number;
  onSelect: (id: ToolboxFeatureId) => void;
}) {
  const status = item.useEntryStatus(dataRevision);
  const isCritical = status?.tone === "critical";

  return (
    <button
      type="button"
      className="toolbox-row"
      data-testid={`toolbox-tile-${item.id}`}
      onClick={() => onSelect(item.id)}
    >
      <span className="toolbox-row__lead">
        <span className="toolbox-row__icon">
          {TOOLBOX_FEATURE_BINDINGS[item.id].renderIcon()}
        </span>
        <span className="toolbox-row__title">{item.title}</span>
      </span>

      <span className="toolbox-row__tail">
        {status?.text && (
          <span
            className={`toolbox-row__status tabular${isCritical ? " is-critical" : ""}`}
            data-testid={`toolbox-status-${item.id}`}
          >
            {status.text}
          </span>
        )}
        <ChevronRight
          size={16}
          strokeWidth={1.8}
          className="toolbox-row__chevron"
          aria-hidden="true"
        />
      </span>
    </button>
  );
}

function ToolboxOverview({
  dataRevision,
  onSelectFeature,
}: {
  dataRevision: number;
  onSelectFeature: (feature: ToolboxFeatureId) => void;
}) {
  const headerMeta = useScheduleHeaderMeta(dataRevision);

  return (
    <div className="toolbox-page">
      <header className="page-header">
        <div>
          <h1 className="page-header__title">功能</h1>
          <p
            className="page-header__subtitle tabular"
            data-testid="toolbox-subtitle"
          >
            {headerMeta}
          </p>
        </div>
      </header>

      <div className="toolbox-groups" aria-label="功能箱模块列表">
        {TOOLBOX_GROUPS.map((group) => {
          const items = TOOLBOX_FEATURES.filter((f) => f.group === group.id);
          if (items.length === 0) return null;
          return (
            <section
              key={group.id}
              className="toolbox-group"
              aria-label={group.label}
              data-testid={`toolbox-group-${group.id}`}
            >
              <h2 className="toolbox-group__label">{group.label}</h2>
              <div className="toolbox-group__list">
                {items.map((item) => (
                  <ToolboxEntryRow
                    key={item.id}
                    item={item}
                    dataRevision={dataRevision}
                    onSelect={onSelectFeature}
                  />
                ))}
              </div>
            </section>
          );
        })}
      </div>
    </div>
  );
}

export function ToolboxPage({
  activeFeature,
  dataRevision = 0,
  initialQuestionBankId = null,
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
            initialQuestionBankId,
            onBack: () => onSelectFeature(null),
            onOpenAccountCenter,
          })}
        </>
      );
    }
  }

  return (
    <ToolboxOverview
      dataRevision={dataRevision}
      onSelectFeature={(id) => onSelectFeature(id)}
    />
  );
}
