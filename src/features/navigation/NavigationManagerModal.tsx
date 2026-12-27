import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  ArrowDown,
  ArrowUp,
  Lock,
  Plus,
  RotateCcw,
  Undo2,
  X,
} from "lucide-react";
import {
  PRIMARY_NAV_ITEMS,
  type PinnableFeatureId,
} from "../../app/navigation";
import type { ApiResponse } from "../../platform/contracts";
import type { ViewportMode } from "../../platform/viewport";
import { ModalSheet } from "../../shared/ModalSheet";
import { renderToolboxFeatureIcon } from "../toolbox/featureIcons";
import {
  resolveEnabledToolboxFeatureMetas,
  TOOLBOX_GROUPS,
  type ToolboxFeatureMeta,
} from "../toolbox/catalog";
import { deriveNavigationLayout } from "./layout";
import {
  MOBILE_PINNED_LIMIT,
  type NavigationLayoutKind,
  type NavigationPreferencesSnapshot,
} from "./types";
import "./navigationManager.css";

interface NavigationManagerModalProps {
  open: boolean;
  viewport: ViewportMode;
  snapshot: NavigationPreferencesSnapshot;
  enabledFeatures?: readonly ToolboxFeatureMeta[];
  saving: boolean;
  onClose: () => void;
  onSave: (
    layout: NavigationLayoutKind,
    pinned: PinnableFeatureId[],
    expectedRevision: number,
    expectedOwnerSpaceId?: string
  ) => Promise<ApiResponse<NavigationPreferencesSnapshot>>;
  onSaved: () => void;
}

function sameIdList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((item, index) => item === b[index]);
}

function layoutDisplayName(layout: NavigationLayoutKind): string {
  return layout === "mobile" ? "窄屏布局" : "宽屏布局";
}

interface AcknowledgedConflict {
  ownerSpaceId: string;
  layout: NavigationLayoutKind;
  revision: number;
}

export function NavigationManagerModal({
  open,
  viewport,
  snapshot,
  enabledFeatures = resolveEnabledToolboxFeatureMetas(),
  saving,
  onClose,
  onSave,
  onSaved,
}: NavigationManagerModalProps) {
  const [lockedLayout, setLockedLayout] =
    useState<NavigationLayoutKind>(viewport);
  const [baseOwnerSpaceId, setBaseOwnerSpaceId] = useState(
    snapshot.ownerSpaceId
  );
  const [baseRevision, setBaseRevision] = useState(snapshot[viewport].revision);
  const [initialPinned, setInitialPinned] = useState<PinnableFeatureId[]>([]);
  const [draftPinned, setDraftPinned] = useState<PinnableFeatureId[]>([]);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [acknowledgedConflict, setAcknowledgedConflict] =
    useState<AcknowledgedConflict | null>(null);

  const wasOpenRef = useRef(false);
  const submittingRef = useRef(false);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (open && !wasOpenRef.current) {
      const targetLayout: NavigationLayoutKind = viewport;
      const derived = deriveNavigationLayout(
        snapshot,
        targetLayout,
        enabledFeatures
      );
      setLockedLayout(targetLayout);
      setBaseOwnerSpaceId(snapshot.ownerSpaceId);
      setBaseRevision(snapshot[targetLayout].revision);
      setInitialPinned(derived.displayedPinned);
      setDraftPinned(derived.displayedPinned);
      setErrorMsg(null);
      setAcknowledgedConflict(null);
      submittingRef.current = false;
    } else if (
      open &&
      wasOpenRef.current &&
      snapshot.ownerSpaceId !== baseOwnerSpaceId
    ) {
      // 账号空间已切换：立即隔离/清空旧账号草稿并关闭当前编辑弹层，禁止将旧草稿套用到新账号
      const derived = deriveNavigationLayout(
        snapshot,
        lockedLayout,
        enabledFeatures
      );
      setBaseOwnerSpaceId(snapshot.ownerSpaceId);
      setBaseRevision(snapshot[lockedLayout].revision);
      setInitialPinned(derived.displayedPinned);
      setDraftPinned(derived.displayedPinned);
      setErrorMsg(null);
      setAcknowledgedConflict(null);
      submittingRef.current = false;
      onCloseRef.current();
    }
    wasOpenRef.current = open;
  }, [open, viewport, snapshot, enabledFeatures, baseOwnerSpaceId, lockedLayout]);

  const capacity =
    lockedLayout === "mobile" ? MOBILE_PINNED_LIMIT : enabledFeatures.length;
  const lockedSlot = snapshot[lockedLayout];
  const latestDerived = useMemo(
    () => deriveNavigationLayout(snapshot, lockedLayout, enabledFeatures),
    [snapshot, lockedLayout, enabledFeatures]
  );

  const viewportChangedDuringEdit = open && viewport !== lockedLayout;
  const ownerSpaceChangedDuringEdit =
    open && snapshot.ownerSpaceId !== baseOwnerSpaceId;
  const activeRevision =
    acknowledgedConflict &&
    acknowledgedConflict.ownerSpaceId === baseOwnerSpaceId &&
    acknowledgedConflict.layout === lockedLayout
      ? acknowledgedConflict.revision
      : baseRevision;
  const remoteUpdatedDuringEdit =
    open && !ownerSpaceChangedDuringEdit && lockedSlot.revision !== activeRevision;

  const featureById = useMemo(
    () =>
      new Map<PinnableFeatureId, ToolboxFeatureMeta>(
        enabledFeatures.map((item) => [item.id, item])
      ),
    [enabledFeatures]
  );

  const draftSet = useMemo(() => new Set<string>(draftPinned), [draftPinned]);
  const isAtCapacity = draftPinned.length >= capacity;

  const availableGroups = useMemo(
    () =>
      TOOLBOX_GROUPS.map((group) => ({
        id: group.id,
        label: group.label,
        items: enabledFeatures.filter(
          (item) => item.group === group.id && !draftSet.has(item.id)
        ),
      })).filter((group) => group.items.length > 0),
    [enabledFeatures, draftSet]
  );

  const comparisonBase =
    acknowledgedConflict && !remoteUpdatedDuringEdit
      ? latestDerived.displayedPinned
      : initialPinned;
  const hasChanges = !sameIdList(draftPinned, comparisonBase);
  const canResetToDefault = draftPinned.length > 0;

  const handleAdd = (id: PinnableFeatureId) => {
    if (saving || draftSet.has(id) || draftPinned.length >= capacity) return;
    setErrorMsg(null);
    setDraftPinned((prev) => [...prev, id]);
  };

  const handleRemove = (id: PinnableFeatureId) => {
    if (saving) return;
    setErrorMsg(null);
    setDraftPinned((prev) => prev.filter((item) => item !== id));
  };

  const handleMove = (index: number, delta: -1 | 1) => {
    if (saving) return;
    const nextIndex = index + delta;
    if (nextIndex < 0 || nextIndex >= draftPinned.length) return;
    setErrorMsg(null);
    setDraftPinned((prev) => {
      const next = prev.slice();
      const [moved] = next.splice(index, 1);
      next.splice(nextIndex, 0, moved);
      return next;
    });
  };

  const handleResetDraft = () => {
    if (saving) return;
    setErrorMsg(null);
    setDraftPinned([]);
  };

  const handleReloadLatest = () => {
    setBaseOwnerSpaceId(snapshot.ownerSpaceId);
    setBaseRevision(lockedSlot.revision);
    setInitialPinned(latestDerived.displayedPinned);
    setDraftPinned(latestDerived.displayedPinned);
    setErrorMsg(null);
    setAcknowledgedConflict(null);
  };

  const handleConfirmSave = async () => {
    if (
      saving ||
      submittingRef.current ||
      !hasChanges ||
      ownerSpaceChangedDuringEdit ||
      remoteUpdatedDuringEdit
    ) {
      return;
    }
    if (
      snapshot.ownerSpaceId !== baseOwnerSpaceId ||
      lockedSlot.revision !== activeRevision
    ) {
      return;
    }
    setErrorMsg(null);
    submittingRef.current = true;
    try {
      const res = await onSave(
        lockedLayout,
        draftPinned,
        activeRevision,
        baseOwnerSpaceId
      );
      if (res.ok) {
        onSaved();
        return;
      }
      if (res.code === "VERSION_CONFLICT") {
        setAcknowledgedConflict(null);
      }
      setErrorMsg(res.message || "保存导航布局失败，请重试");
    } finally {
      submittingRef.current = false;
    }
  };

  const previewItems = useMemo(() => {
    const fixedHome = PRIMARY_NAV_ITEMS[0];
    const fixedToolbox = PRIMARY_NAV_ITEMS[1];
    const fixedAccount = PRIMARY_NAV_ITEMS[2];
    return [
      { id: fixedHome.id, label: fixedHome.label, fixed: true },
      { id: fixedToolbox.id, label: fixedToolbox.label, fixed: true },
      ...draftPinned.map((id) => ({
        id,
        label: featureById.get(id)?.title ?? id,
        fixed: false,
      })),
      { id: fixedAccount.id, label: fixedAccount.label, fixed: true },
    ];
  }, [draftPinned, featureById]);

  const modalVariant = viewport === "mobile" ? "sheet" : "dialog";

  return (
    <ModalSheet
      open={open}
      onClose={onClose}
      disableDismiss={saving}
      variant={modalVariant}
      labelledBy="nav-manager-title"
      panelTestId="nav-manager-modal"
      panelClassName="nav-manager-sheet"
    >
      <div className="nav-manager">
        <div className="shared-modal__head nav-manager__head">
          <div className="shared-modal__head-text">
            <h2 id="nav-manager-title" className="shared-modal__title">
              管理导航
            </h2>
            <p className="shared-modal__subtitle tabular" data-testid="nav-manager-scope">
              {layoutDisplayName(lockedLayout)} · 已用 {draftPinned.length} /{" "}
              {capacity} 个自定义槽位
            </p>
          </div>
          <button
            type="button"
            className="shared-modal__close"
            disabled={saving}
            onClick={onClose}
            aria-label="关闭管理导航"
            data-testid="nav-manager-close-btn"
          >
            <X size={18} strokeWidth={2} aria-hidden="true" />
          </button>
        </div>

        <div className="nav-manager__body">
          {viewportChangedDuringEdit && (
            <div
              className="nav-manager__notice"
              role="status"
              data-testid="nav-manager-viewport-lock-notice"
            >
              <AlertCircle size={15} strokeWidth={2} aria-hidden="true" />
              <span>
                当前窗口宽度已变化，本次编辑仍锁定保存至{layoutDisplayName(lockedLayout)}。
              </span>
            </div>
          )}

          {latestDerived.borrowedFrom && !remoteUpdatedDuringEdit && (
            <div className="nav-manager__notice" role="status">
              <AlertCircle size={15} strokeWidth={2} aria-hidden="true" />
              <span>
                当前{layoutDisplayName(lockedLayout)}尚未单独配置，正借用
                {layoutDisplayName(latestDerived.borrowedFrom)}的入口；调整或恢复默认并保存后将独立保存。
              </span>
            </div>
          )}

          {latestDerived.hasUnsupportedVersion && (
            <div className="nav-manager__notice" role="status">
              <AlertCircle size={15} strokeWidth={2} aria-hidden="true" />
              <span>
                检测到更高版本保存的导航布局。不保存即可原样保留；若保存将按当前版本更新此布局。
              </span>
            </div>
          )}

          {remoteUpdatedDuringEdit && (
            <div
              className="feedback-banner feedback-banner--error nav-manager__conflict"
              role="alert"
              data-testid="nav-manager-remote-conflict"
            >
              <div className="nav-manager__conflict-text">
                <strong>导航配置已在其他地方更新</strong>
                <span>你的草稿已保留，可重新加载最新布局或确认后以当前草稿覆盖。</span>
              </div>
              <div className="nav-manager__conflict-actions">
                <button
                  type="button"
                  className="nav-manager__inline-btn"
                  disabled={saving}
                  onClick={handleReloadLatest}
                  data-testid="nav-manager-reload-latest"
                >
                  加载最新
                </button>
                <button
                  type="button"
                  className="nav-manager__inline-btn"
                  disabled={saving}
                  onClick={() => {
                    if (snapshot.ownerSpaceId !== baseOwnerSpaceId) return;
                    setAcknowledgedConflict({
                      ownerSpaceId: baseOwnerSpaceId,
                      layout: lockedLayout,
                      revision: lockedSlot.revision,
                    });
                    setErrorMsg(null);
                  }}
                  data-testid="nav-manager-keep-draft"
                >
                  保留草稿
                </button>
              </div>
            </div>
          )}

          {errorMsg && (
            <div
              className="feedback-banner feedback-banner--error"
              role="alert"
              data-testid="nav-manager-error"
            >
              <span>{errorMsg}</span>
              <button
                type="button"
                className="feedback-banner__close"
                onClick={() => setErrorMsg(null)}
                aria-label="关闭错误提示"
              >
                关闭
              </button>
            </div>
          )}

          {/* 顶部实际顺序预览 */}
          <section className="nav-manager__section" aria-label="导航栏预览">
            <div className="nav-manager__section-head">
              <h3 className="nav-manager__section-title">预览顺序</h3>
              <span className="nav-manager__section-hint">固定项不可移除</span>
            </div>
            <ol
              className="nav-manager__preview"
              data-testid="nav-manager-preview"
            >
              {previewItems.map((item, idx) => (
                <li
                  key={`${item.fixed ? "fixed" : "custom"}:${item.id}`}
                  className={`nav-manager__chip${item.fixed ? " is-fixed" : " is-custom"}`}
                  aria-label={`${item.label}，第 ${idx + 1} 项${item.fixed ? "，固定入口" : "，已加入自定义入口"}`}
                >
                  {item.fixed && (
                    <Lock size={11} strokeWidth={2.2} aria-hidden="true" />
                  )}
                  <span>{item.label}</span>
                </li>
              ))}
            </ol>
          </section>

          {/* 已加入区域（始终可见，确保全部移入时仍可找回） */}
          <section
            className="nav-manager__section"
            aria-label="已加入导航的功能"
            data-testid="nav-manager-pinned-section"
          >
            <div className="nav-manager__section-head">
              <h3 className="nav-manager__section-title">
                已加入导航（{draftPinned.length}）
              </h3>
              {lockedLayout === "mobile" && isAtCapacity && (
                <span
                  className="nav-manager__limit-note"
                  role="status"
                  data-testid="nav-manager-limit-hint"
                >
                  底栏最多放 {MOBILE_PINNED_LIMIT} 个自定义入口，请先移回一项
                </span>
              )}
            </div>

            {draftPinned.length === 0 ? (
              <div className="nav-manager__empty-box">
                当前仅保留「首页、功能、个人中心」固定入口，可从下方选择功能加入。
              </div>
            ) : (
              <ul className="nav-manager__list">
                {draftPinned.map((id, index) => {
                  const feature = featureById.get(id);
                  const title = feature?.title ?? id;
                  const positionLabel = `第 ${index + 1} / ${draftPinned.length} 位`;
                  return (
                    <li
                      key={id}
                      className="nav-manager__row"
                      data-testid={`nav-pinned-row-${id}`}
                    >
                      <div className="nav-manager__row-main">
                        <span className="nav-manager__row-icon">
                          {renderToolboxFeatureIcon(id, {
                            size: 16,
                            strokeWidth: 1.9,
                          })}
                        </span>
                        <div className="nav-manager__row-text">
                          <span className="nav-manager__row-title">{title}</span>
                          <span className="nav-manager__row-meta tabular">
                            已加入 · {positionLabel}
                          </span>
                        </div>
                      </div>
                      <div className="nav-manager__row-actions">
                        <button
                          type="button"
                          className="nav-manager__icon-btn"
                          disabled={saving || index === 0}
                          onClick={() => handleMove(index, -1)}
                          aria-label={`上移 ${title}（当前${positionLabel}）`}
                          data-testid={`nav-move-up-${id}`}
                        >
                          <ArrowUp size={15} strokeWidth={2} aria-hidden="true" />
                        </button>
                        <button
                          type="button"
                          className="nav-manager__icon-btn"
                          disabled={saving || index === draftPinned.length - 1}
                          onClick={() => handleMove(index, 1)}
                          aria-label={`下移 ${title}（当前${positionLabel}）`}
                          data-testid={`nav-move-down-${id}`}
                        >
                          <ArrowDown size={15} strokeWidth={2} aria-hidden="true" />
                        </button>
                        <button
                          type="button"
                          className="nav-manager__text-btn"
                          disabled={saving}
                          onClick={() => handleRemove(id)}
                          aria-label={`将 ${title} 移回功能列表`}
                          data-testid={`nav-remove-${id}`}
                        >
                          <Undo2 size={14} strokeWidth={2} aria-hidden="true" />
                          <span>移回功能</span>
                        </button>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>

          {/* 可加入区域 */}
          <section
            className="nav-manager__section"
            aria-label="可加入导航的功能"
            data-testid="nav-manager-available-section"
          >
            <div className="nav-manager__section-head">
              <h3 className="nav-manager__section-title">可加入的功能</h3>
              <span className="nav-manager__section-hint">
                可连续点选多个后一次保存
              </span>
            </div>

            {availableGroups.length === 0 ? (
              <div className="nav-manager__empty-box">
                当前全部可用功能均已加入此导航布局。
              </div>
            ) : (
              <div className="nav-manager__groups">
                {availableGroups.map((group) => (
                  <div key={group.id} className="nav-manager__group">
                    <h4 className="nav-manager__group-label">{group.label}</h4>
                    <ul className="nav-manager__list">
                      {group.items.map((item) => (
                        <li
                          key={item.id}
                          className="nav-manager__row"
                          data-testid={`nav-available-row-${item.id}`}
                        >
                          <div className="nav-manager__row-main">
                            <span className="nav-manager__row-icon">
                              {renderToolboxFeatureIcon(item.id, {
                                size: 16,
                                strokeWidth: 1.9,
                              })}
                            </span>
                            <span className="nav-manager__row-title">
                              {item.title}
                            </span>
                          </div>
                          <button
                            type="button"
                            className="nav-manager__add-btn"
                            disabled={saving || isAtCapacity}
                            aria-pressed={false}
                            aria-label={
                              isAtCapacity
                                ? `${item.title}（已达上限，请先移回一项）`
                                : `将 ${item.title} 加入导航`
                            }
                            data-testid={`nav-add-${item.id}`}
                            onClick={() => handleAdd(item.id)}
                          >
                            <Plus size={14} strokeWidth={2.2} aria-hidden="true" />
                            <span>加入</span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>

        <footer className="nav-manager__footer">
          <button
            type="button"
            className="btn-ghost nav-manager__reset-btn"
            disabled={saving || !canResetToDefault}
            onClick={handleResetDraft}
            data-testid="nav-manager-reset-btn"
          >
            <RotateCcw size={14} strokeWidth={2} aria-hidden="true" />
            <span>恢复默认</span>
          </button>

          <div className="nav-manager__footer-right">
            <button
              type="button"
              className="btn-secondary"
              disabled={saving}
              onClick={onClose}
              data-testid="nav-manager-cancel-btn"
            >
              取消
            </button>
            <button
              type="button"
              className="btn-primary"
              disabled={
                saving ||
                !hasChanges ||
                ownerSpaceChangedDuringEdit ||
                remoteUpdatedDuringEdit
              }
              onClick={() => void handleConfirmSave()}
              data-testid="nav-manager-save-btn"
            >
              {saving ? "保存中…" : "保存"}
            </button>
          </div>
        </footer>
      </div>
    </ModalSheet>
  );
}
