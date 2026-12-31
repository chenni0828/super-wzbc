import { useState } from "react";
import {
  AlertCircle,
  ChevronRight,
  Cloud,
  CloudDownload,
  RefreshCw,
} from "lucide-react";
import { EmptyStateCard } from "../../shared/EmptyStateCard";
import { InlineSyncProgress } from "../../shared/InlineSyncProgress";
import { SelectField } from "../../shared/SelectField";
import {
  formatOfficialBytes,
  formatOfficialDate,
  formatOfficialDateTime,
  matchLocalOfficialBanks,
  resolveOfficialBankInstallState,
} from "./officialBankFlow";
import type {
  OfficialBankCatalogResponse,
  PublicOfficialBankItem,
  QuestionBankSummary,
} from "./types";

interface OfficialBankTabProps {
  banks: readonly QuestionBankSummary[];
  checkingBanks: boolean;
  banksError: string | null;
  catalog: OfficialBankCatalogResponse | null;
  loading: boolean;
  error: string | null;
  busyItemId: string | null;
  busyLabel: string | null;
  legacyPrefixes: Readonly<Record<string, string>>;
  onRefresh: () => void;
  onInstall: (item: PublicOfficialBankItem) => void;
  onRequestUpdate: (
    item: PublicOfficialBankItem,
    localBank: QuestionBankSummary,
    mode: "content" | "meta"
  ) => void;
  onOpenBank: (bankId: string) => void;
}

export function OfficialBankTab({
  banks,
  checkingBanks,
  banksError,
  catalog,
  loading,
  error,
  busyItemId,
  busyLabel,
  legacyPrefixes,
  onRefresh,
  onInstall,
  onRequestUpdate,
  onOpenBank,
}: OfficialBankTabProps) {
  const items = catalog?.items ?? [];
  const checkedTime = formatOfficialDateTime(catalog?.fetchedAt);
  const anyBusy = busyItemId !== null;
  const [selectedCopies, setSelectedCopies] = useState<Record<string, string>>({});

  return (
    <div key="cloud" className="qb-pane" data-testid="qb-official-pane">
      <div className="qb-section-head">
        <span className="qb-section-title tabular">
          {catalog
            ? items.length > 0
              ? `共 ${items.length} 套官方题库${checkedTime ? ` · 检查于 ${checkedTime}` : ""}`
              : `本校官方题库${checkedTime ? ` · 检查于 ${checkedTime}` : ""}`
            : "本校官方题库"}
        </span>
        <button
          type="button"
          className="qb-light-btn"
          disabled={loading || anyBusy}
          onClick={onRefresh}
          data-testid="qb-official-refresh-btn"
        >
          <RefreshCw
            size={13}
            strokeWidth={2}
            className={loading ? "qb-spin" : undefined}
            aria-hidden="true"
          />
          <span>{loading ? "刷新中" : "刷新"}</span>
        </button>
      </div>

      {anyBusy && (
        <InlineSyncProgress
          message={busyLabel || "正在下载并导入官方题库…"}
          testId="qb-official-progress"
        />
      )}

      {banksError ? (
        <EmptyStateCard
          tone="error"
          role="alert"
          icon={<AlertCircle size={17} strokeWidth={1.9} />}
          title="无法核对已导入的题库"
          description={banksError}
          actions={[{ label: "重试", onClick: onRefresh, showChevron: false }]}
        />
      ) : loading && !catalog ? (
        <EmptyStateCard
          busy
          icon={<Cloud size={17} strokeWidth={1.8} />}
          title="正在获取官方题库"
          description="正在拉取本校公开题库目录，无需登录云账号"
        />
      ) : error && !catalog ? (
        <EmptyStateCard
          tone="error"
          role="alert"
          icon={<AlertCircle size={17} strokeWidth={1.9} />}
          title="官方题库目录读取失败"
          description={error}
          actions={[
            {
              label: "重试",
              onClick: onRefresh,
              showChevron: false,
            },
          ]}
        />
      ) : items.length === 0 ? (
        <EmptyStateCard
          icon={<Cloud size={17} strokeWidth={1.8} />}
          testId="qb-official-empty"
          title="本校暂未发布官方题库"
          description="管理员发布官方题库后将在此展示，您也可以通过右上角「导入」添加个人题库"
          actions={[
            {
              label: "刷新目录",
              onClick: onRefresh,
              showChevron: false,
            },
          ]}
        />
      ) : (
        <div className="qb-list-surface" data-testid="qb-official-list">
          {items.map((item) => {
            const copies = matchLocalOfficialBanks(
              item,
              banks,
              legacyPrefixes[item.itemId]
            );
            const localBank = copies.length === 1 ? copies[0]
              : copies.find(bank => bank.id === selectedCopies[item.itemId]) ?? null;
            const needsChoice = copies.length > 1 && !localBank;
            const state = resolveOfficialBankInstallState(item, localBank);
            const sizeLabel = formatOfficialBytes(item.byteLength);
            const dateLabel = formatOfficialDate(item.updatedAt);
            const isItemBusy = busyItemId === item.itemId;
            const hasFile = Boolean(item.fileId && item.contentSha256);
            const matchingLegacy = !legacyPrefixes[item.itemId] &&
              banks.some(bank => !bank.officialItemId && bank.id.startsWith("official_"));

            return (
              <div
                key={item.itemId}
                className="qb-official-row"
                data-testid={`qb-official-row-${item.itemId}`}
              >
                <div className="qb-bank-row__main">
                  <div className="qb-bank-row__title-line">
                    <span className="qb-bank-row__title">{item.title}</span>
                    {state.kind === "content_update" || state.kind === "meta_update" ? (
                      <span className="qb-pill qb-pill--notice tabular">
                        有更新
                      </span>
                    ) : state.kind === "up_to_date" ? (
                      <span className="qb-pill">已导入</span>
                    ) : null}
                  </div>
                  {copies.length > 1 ? (
                    <SelectField
                      size="sm"
                      value={localBank?.id ?? ""}
                      ariaLabel={`选择「${item.title}」的本机副本`}
                      placeholder={`选择要打开或更新的副本（${copies.length} 份）`}
                      testId={`qb-official-copies-${item.itemId}`}
                      options={copies.map((bank, index) => ({
                        value: bank.id,
                        label: `${index + 1}. ${bank.name} · 已答 ${bank.answeredCount}/${bank.totalQuestions}${bank.officialVersion ? ` · v${bank.officialVersion}` : ""}`,
                      }))}
                      disabled={anyBusy || checkingBanks}
                      onChange={id => setSelectedCopies(prev => ({ ...prev, [item.itemId]: id }))}
                    />
                  ) : item.summary && (
                    <p className="qb-official-summary">{item.summary}</p>
                  )}
                  <div className="qb-bank-row__meta tabular">
                    <span>v{item.version}</span>
                    {item.questionCount != null && (
                      <span>· {item.questionCount} 题</span>
                    )}
                    {sizeLabel && <span>· {sizeLabel}</span>}
                    {dateLabel && <span>· {dateLabel} 更新</span>}
                  </div>
                </div>

                <div className="qb-bank-row__right">
                  {needsChoice ? null : state.kind === "not_installed" ? (
                    <button
                      type="button"
                      className="qb-light-btn"
                      disabled={anyBusy || loading || checkingBanks || matchingLegacy || !hasFile}
                      onClick={() => onInstall(item)}
                      data-testid={`qb-official-download-${item.itemId}`}
                    >
                      <CloudDownload size={13} strokeWidth={2} aria-hidden="true" />
                      <span>{isItemBusy ? "导入中…" : "下载导入"}</span>
                    </button>
                  ) : state.kind === "up_to_date" ? (
                    <button
                      type="button"
                      className="qb-light-btn"
                      disabled={anyBusy}
                      onClick={() => onOpenBank(state.localBank.id)}
                      data-testid={`qb-official-open-${item.itemId}`}
                    >
                      <span>去刷题</span>
                      <ChevronRight size={13} strokeWidth={2} aria-hidden="true" />
                    </button>
                  ) : (
                    <div className="qb-official-row__actions">
                      <button
                        type="button"
                        className="qb-light-btn qb-light-btn--strong"
                        disabled={anyBusy || loading || checkingBanks || !hasFile}
                        onClick={() =>
                          onRequestUpdate(
                            item,
                            state.localBank,
                            state.kind === "meta_update" ? "meta" : "content"
                          )
                        }
                        data-testid={`qb-official-update-${item.itemId}`}
                      >
                        <RefreshCw
                          size={13}
                          strokeWidth={2}
                          className={isItemBusy ? "qb-spin" : undefined}
                          aria-hidden="true"
                        />
                        <span>{isItemBusy ? "更新中…" : "更新"}</span>
                      </button>
                      <button
                        type="button"
                        className="qb-official-open-link"
                        disabled={anyBusy}
                        onClick={() => onOpenBank(state.localBank.id)}
                      >
                        打开
                      </button>
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      <p className="qb-official-footnote">
        官方题库可免登录下载。更新前可预览变化，个人笔记和刷题进度会保留。
      </p>
    </div>
  );
}
