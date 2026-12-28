import { useEffect, useRef, useState, type ReactNode } from "react";
import { ChevronRight, LayoutGrid, SlidersHorizontal } from "lucide-react";
import type {
  PinnableFeatureId,
  ToolboxFeatureId,
} from "../../app/navigation";
import type { ApiResponse } from "../../platform/contracts";
import type { ViewportMode } from "../../platform/viewport";
import { EmptyStateCard } from "../../shared/EmptyStateCard";
import { FloatingNotice } from "../../shared/FloatingNotice";
import { CountdownDetailPage } from "../countdown";
import { ElectricityDetailPage } from "../electricity";
import { ExamsDetailPage } from "../exams";
import { LibrarySeatDetailPage } from "../library-seat";
import {
  createEmptyNavigationPreferencesSnapshot,
  deriveNavigationLayout,
  NavigationManagerModal,
  type DerivedNavigationLayout,
  type NavigationLayoutKind,
  type NavigationPreferencesSnapshot,
} from "../navigation";
import { QuestionBankPage } from "../question-bank";
import { CourseManagerPage, useScheduleHeaderMeta } from "../schedule";
import { TasksDetailPage } from "../tasks";
import { renderToolboxFeatureIcon } from "./featureIcons";
import {
  isToolboxFeatureEnabled,
  TOOLBOX_FEATURES,
  type ToolboxFeatureDescriptor,
} from "./registry";
import "./ToolboxPage.css";

interface ToolboxPageProps {
  activeFeature: ToolboxFeatureId | null;
  viewport?: ViewportMode;
  dataRevision?: number;
  initialQuestionBankId?: string | null;
  showBackButton?: boolean;
  backLabel?: string;
  navSnapshot?: NavigationPreferencesSnapshot;
  derivedLayout?: DerivedNavigationLayout;
  savingNavigation?: boolean;
  onSaveNavigationLayout?: (
    layout: NavigationLayoutKind,
    pinned: PinnableFeatureId[],
    expectedRevision: number,
    expectedOwnerSpaceId?: string
  ) => Promise<ApiResponse<NavigationPreferencesSnapshot>>;
  onBack?: () => void;
  onQuestionBankSubViewChange?: (inSubView: boolean) => void;
  onSelectFeature: (feature: ToolboxFeatureId | null) => void;
  onOpenAccountCenter: () => void;
}

interface ToolboxFeatureBinding {
  renderPage: (ctx: {
    dataRevision: number;
    initialQuestionBankId?: string | null;
    showBackButton: boolean;
    backLabel: string;
    onBack: () => void;
    onOpenAccountCenter: () => void;
    onQuestionBankSubViewChange?: (inSubView: boolean) => void;
  }) => ReactNode;
}

const TOOLBOX_FEATURE_BINDINGS: Record<ToolboxFeatureId, ToolboxFeatureBinding> = {
  courses: {
    renderPage: ({
      dataRevision,
      showBackButton,
      backLabel,
      onBack,
      onOpenAccountCenter,
    }) => (
      <CourseManagerPage
        initialTab="courses"
        refreshKey={dataRevision}
        showBackButton={showBackButton}
        backLabel={backLabel}
        onBack={onBack}
        onOpenAccountCenter={onOpenAccountCenter}
      />
    ),
  },
  "schedule-editor": {
    // 作为首页课表直达「课表设置」页签的深度路由别名，不在功能总览中单独展示
    renderPage: ({
      dataRevision,
      showBackButton,
      backLabel,
      onBack,
      onOpenAccountCenter,
    }) => (
      <CourseManagerPage
        initialTab="settings"
        refreshKey={dataRevision}
        showBackButton={showBackButton}
        backLabel={backLabel}
        onBack={onBack}
        onOpenAccountCenter={onOpenAccountCenter}
      />
    ),
  },
  "schedule-preview": {
    // 作为首页课表直达「学期预览」周视图页签的深度路由别名，不在功能总览中单独展示
    renderPage: ({
      dataRevision,
      showBackButton,
      backLabel,
      onBack,
      onOpenAccountCenter,
    }) => (
      <CourseManagerPage
        initialTab="preview"
        refreshKey={dataRevision}
        showBackButton={showBackButton}
        backLabel={backLabel}
        onBack={onBack}
        onOpenAccountCenter={onOpenAccountCenter}
      />
    ),
  },
  exams: {
    renderPage: ({
      dataRevision,
      showBackButton,
      backLabel,
      onBack,
      onOpenAccountCenter,
    }) => (
      <ExamsDetailPage
        refreshKey={dataRevision}
        showBackButton={showBackButton}
        backLabel={backLabel}
        onBack={onBack}
        onOpenAccountCenter={onOpenAccountCenter}
      />
    ),
  },
  electricity: {
    renderPage: ({
      dataRevision,
      showBackButton,
      backLabel,
      onBack,
      onOpenAccountCenter,
    }) => (
      <ElectricityDetailPage
        refreshKey={dataRevision}
        showBackButton={showBackButton}
        backLabel={backLabel}
        onBack={onBack}
        onOpenAccountCenter={onOpenAccountCenter}
      />
    ),
  },
  "library-seat": {
    renderPage: ({
      dataRevision,
      showBackButton,
      backLabel,
      onBack,
      onOpenAccountCenter,
    }) => (
      <LibrarySeatDetailPage
        refreshKey={dataRevision}
        showBackButton={showBackButton}
        backLabel={backLabel}
        onBack={onBack}
        onOpenAccountCenter={onOpenAccountCenter}
      />
    ),
  },
  tasks: {
    renderPage: ({
      dataRevision,
      showBackButton,
      backLabel,
      onBack,
      onOpenAccountCenter,
    }) => (
      <TasksDetailPage
        refreshKey={dataRevision}
        showBackButton={showBackButton}
        backLabel={backLabel}
        onBack={onBack}
        onOpenAccountCenter={onOpenAccountCenter}
      />
    ),
  },
  "question-bank": {
    renderPage: ({
      dataRevision,
      initialQuestionBankId,
      showBackButton,
      backLabel,
      onBack,
      onQuestionBankSubViewChange,
    }) => (
      <QuestionBankPage
        refreshKey={dataRevision}
        initialBankId={initialQuestionBankId}
        showBackButton={showBackButton}
        backLabel={backLabel}
        onSubViewActiveChange={onQuestionBankSubViewChange}
        onBack={onBack}
      />
    ),
  },
  countdown: {
    renderPage: ({ dataRevision, showBackButton, backLabel, onBack }) => (
      <CountdownDetailPage
        refreshKey={dataRevision}
        showBackButton={showBackButton}
        backLabel={backLabel}
        onBack={onBack}
      />
    ),
  },
};

const TOOLBOX_FEATURE_BY_ID = new Map<string, ToolboxFeatureDescriptor>(
  TOOLBOX_FEATURES.map((item) => [item.id, item])
);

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
          {renderToolboxFeatureIcon(item.id, { size: 18, strokeWidth: 1.8 })}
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
  viewport,
  dataRevision,
  navSnapshot,
  derivedLayout,
  savingNavigation,
  onSaveNavigationLayout,
  onSelectFeature,
}: {
  viewport: ViewportMode;
  dataRevision: number;
  navSnapshot: NavigationPreferencesSnapshot;
  derivedLayout: DerivedNavigationLayout;
  savingNavigation: boolean;
  onSaveNavigationLayout?: (
    layout: NavigationLayoutKind,
    pinned: PinnableFeatureId[],
    expectedRevision: number,
    expectedOwnerSpaceId?: string
  ) => Promise<ApiResponse<NavigationPreferencesSnapshot>>;
  onSelectFeature: (feature: ToolboxFeatureId) => void;
}) {
  const headerMeta = useScheduleHeaderMeta(dataRevision);
  const [managerOpen, setManagerOpen] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const manageBtnRef = useRef<HTMLButtonElement | null>(null);

  const canManageNav = Boolean(onSaveNavigationLayout) && TOOLBOX_FEATURES.length > 0;

  return (
    <div className="toolbox-page">
      <header className="page-header toolbox-page__header">
        <div className="toolbox-page__heading">
          <h1 className="page-header__title">功能</h1>
          <p
            className="page-header__subtitle tabular"
            data-testid="toolbox-subtitle"
          >
            {headerMeta}
          </p>
        </div>

        {canManageNav && (
          <button
            ref={manageBtnRef}
            type="button"
            className="subpage-topbar__action toolbox-manage-btn"
            onClick={() => setManagerOpen(true)}
            data-testid="toolbox-manage-nav-btn"
          >
            <SlidersHorizontal size={14} strokeWidth={2} aria-hidden="true" />
            <span>管理导航</span>
          </button>
        )}
      </header>

      <FloatingNotice
        message={notice}
        tone="info"
        onClose={() => setNotice(null)}
      />

      {derivedLayout.remainingGroups.length === 0 ? (
        <EmptyStateCard
          icon={<LayoutGrid size={17} strokeWidth={1.8} />}
          title={
            TOOLBOX_FEATURES.length > 0
              ? "全部功能已加入导航"
              : "当前学校暂无可用功能"
          }
          description={
            TOOLBOX_FEATURES.length > 0
              ? "可在主导航直接打开各项功能，或点击管理导航将入口移回此处。"
              : "请联系学校管理员核对模块配置。"
          }
          actions={
            canManageNav
              ? [
                  {
                    label: "管理导航",
                    onClick: () => setManagerOpen(true),
                    testId: "toolbox-empty-manage-nav-btn",
                  },
                ]
              : undefined
          }
          testId="toolbox-all-pinned-empty"
        />
      ) : (
        <div className="toolbox-groups" aria-label="功能箱模块列表">
          {derivedLayout.remainingGroups.map((group) => (
            <section
              key={group.id}
              className="toolbox-group"
              aria-label={group.label}
              data-testid={`toolbox-group-${group.id}`}
            >
              <h2 className="toolbox-group__label">{group.label}</h2>
              <div className="toolbox-group__list">
                {group.items.map((item) => {
                  const descriptor = TOOLBOX_FEATURE_BY_ID.get(item.id);
                  if (!descriptor) return null;
                  return (
                    <ToolboxEntryRow
                      key={item.id}
                      item={descriptor}
                      dataRevision={dataRevision}
                      onSelect={onSelectFeature}
                    />
                  );
                })}
              </div>
            </section>
          ))}
        </div>
      )}

      {onSaveNavigationLayout && (
        <NavigationManagerModal
          open={managerOpen}
          viewport={viewport}
          snapshot={navSnapshot}
          saving={savingNavigation}
          onClose={() => setManagerOpen(false)}
          onSave={onSaveNavigationLayout}
          onSaved={() => {
            setManagerOpen(false);
            setNotice("导航已更新");
            window.requestAnimationFrame(() => {
              manageBtnRef.current?.focus();
            });
          }}
        />
      )}
    </div>
  );
}

export function ToolboxPage({
  activeFeature,
  viewport = "desktop",
  dataRevision = 0,
  initialQuestionBankId = null,
  showBackButton = true,
  backLabel = "功能",
  navSnapshot,
  derivedLayout,
  savingNavigation = false,
  onSaveNavigationLayout,
  onBack,
  onQuestionBankSubViewChange,
  onSelectFeature,
  onOpenAccountCenter,
}: ToolboxPageProps) {
  const effectiveSnapshot =
    navSnapshot ?? createEmptyNavigationPreferencesSnapshot("local");
  const effectiveDerived =
    derivedLayout ?? deriveNavigationLayout(effectiveSnapshot, viewport);

  const featureDisabled =
    activeFeature !== null && !isToolboxFeatureEnabled(activeFeature);

  useEffect(() => {
    if (featureDisabled) {
      if (onBack) onBack();
      else onSelectFeature(null);
    }
  }, [featureDisabled, onBack, onSelectFeature]);

  if (activeFeature && !featureDisabled) {
    const binding = TOOLBOX_FEATURE_BINDINGS[activeFeature];
    if (binding) {
      return (
        <>
          {binding.renderPage({
            dataRevision,
            initialQuestionBankId,
            showBackButton,
            backLabel,
            onBack: onBack ?? (() => onSelectFeature(null)),
            onOpenAccountCenter,
            onQuestionBankSubViewChange,
          })}
        </>
      );
    }
  }

  return (
    <ToolboxOverview
      viewport={viewport}
      dataRevision={dataRevision}
      navSnapshot={effectiveSnapshot}
      derivedLayout={effectiveDerived}
      savingNavigation={savingNavigation}
      onSaveNavigationLayout={onSaveNavigationLayout}
      onSelectFeature={(id) => onSelectFeature(id)}
    />
  );
}
