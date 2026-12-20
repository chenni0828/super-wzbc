import { BankExamField, examKey, syncBankExams } from "./BankExamField";
import type { LinkedExamCandidate } from "./types";
import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from "react";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  ClipboardPaste,
  Copy,
  Download,
  FileUp,
  Plus,
  Sparkles,
  X,
} from "lucide-react";
import { useViewportMode } from "../../platform/viewport";
import { useBankModalNotice } from "./useBankNotice";
import { ModalSheet } from "../../shared/ModalSheet";
import { SelectField, type SelectFieldOption } from "../../shared/SelectField";
import { copyTextToClipboard } from "../system/api";
import {
  commitBankImport,
  importExamCandidates,
  FALLBACK_AI_PROMPTS,
  listAiPrompts,
  previewBankImport,
  readTextFromClipboard,
  triggerTextFileDownload,
  upsertQuestion,
} from "./api";
import {
  getQuestionTypeDisplayLabel,
  IMPORT_FORMAT_LABELS,
  QUESTION_TYPE_INTERACTION_LABELS,
  QUESTION_TYPE_LABELS,
  QUESTION_TYPE_ORDER,
  TYPE_LABEL_SUGGESTIONS,
  type AiPromptTemplate,
  type DuplicateStrategy,
  type ImportFormat,
  type ImportPreviewResult,
  type QuestionAnswer,
  type QuestionBankSummary,
  type QuestionOption,
  type QuestionType,
} from "./types";

export type ImportModalTab = "import" | "manual";
export type ImportSourceMode = "direct" | "ai";

interface ImportBankModalProps {
  open: boolean;
  initialTab?: ImportModalTab;
  initialSourceMode?: ImportSourceMode;
  banks: readonly QuestionBankSummary[];
  defaultBankId?: string | null;
  onClose: () => void;
  onImported: (result: {
    bankId: string;
    bankName: string;
    message: string;
    stayOpen?: boolean;
  }) => void;
}

const CREATE_NEW_BANK_VALUE = "__new__";
import { LETTERS as CHOICE_LETTERS, remapChoice, remapMultiple } from "./options";

const FORMAT_OPTIONS: readonly SelectFieldOption[] = [
  { value: "auto", label: IMPORT_FORMAT_LABELS.auto },
  { value: "jsonl", label: IMPORT_FORMAT_LABELS.jsonl },
  { value: "structured_text", label: IMPORT_FORMAT_LABELS.structured_text },
  { value: "json", label: IMPORT_FORMAT_LABELS.json },
  { value: "csv", label: IMPORT_FORMAT_LABELS.csv },
];

const DUPLICATE_OPTIONS: readonly SelectFieldOption[] = [
  { value: "skip", label: "跳过已有重复题（默认）" },
  { value: "overwrite_meta", label: "覆盖更新重复题的解析与章节" },
];

const QUESTION_TYPE_SELECT_OPTIONS: readonly SelectFieldOption[] =
  QUESTION_TYPE_ORDER.map((qt) => ({
    value: qt,
    label: QUESTION_TYPE_INTERACTION_LABELS[qt],
  }));

interface TargetBankFieldProps {
  existingBankOptions: readonly SelectFieldOption[];
  isCreatingNew: boolean;
  selectedBankId: string;
  newBankName: string;
  existingLabel: string;
  inputId: string;
  inputPlaceholder: string;
  inputTestId: string;
  selectTestId: string;
  toggleTestId: string;
  selectAriaLabel: string;
  onBankIdChange: (bankId: string) => void;
  onNewBankNameChange: (name: string) => void;
  onSwitchToCreate: () => void;
  onSwitchToExisting: () => void;
}

function TargetBankField({
  existingBankOptions,
  isCreatingNew,
  selectedBankId,
  newBankName,
  existingLabel,
  inputId,
  inputPlaceholder,
  inputTestId,
  selectTestId,
  toggleTestId,
  selectAriaLabel,
  onBankIdChange,
  onNewBankNameChange,
  onSwitchToCreate,
  onSwitchToExisting,
}: TargetBankFieldProps) {
  const hasExistingBanks = existingBankOptions.length > 0;

  if (!hasExistingBanks) {
    return (
      <div className="qb-field">
        <label className="qb-field__label" htmlFor={inputId}>
          题库名称
        </label>
        <input
          id={inputId}
          type="text"
          className="qb-input"
          placeholder={inputPlaceholder}
          value={newBankName}
          onChange={(e) => onNewBankNameChange(e.target.value)}
          data-testid={inputTestId}
        />
      </div>
    );
  }

  if (isCreatingNew) {
    return (
      <div className="qb-field">
        <div className="qb-section-head">
          <label className="qb-field__label" htmlFor={inputId}>
            新题库名称
          </label>
          <button
            type="button"
            className="qb-field-switch"
            onClick={onSwitchToExisting}
            data-testid={toggleTestId}
          >
            <span>选择已有题库</span>
            <ChevronRight
              size={13}
              strokeWidth={2}
              className="qb-field-switch__chevron"
              aria-hidden="true"
            />
          </button>
        </div>
        <input
          id={inputId}
          type="text"
          className="qb-input"
          placeholder={inputPlaceholder}
          value={newBankName}
          onChange={(e) => onNewBankNameChange(e.target.value)}
          data-testid={inputTestId}
        />
      </div>
    );
  }

  return (
    <div className="qb-field">
      <div className="qb-section-head">
        <label className="qb-field__label">{existingLabel}</label>
        <button
          type="button"
          className="qb-field-switch"
          onClick={onSwitchToCreate}
          data-testid={toggleTestId}
        >
          <Plus size={13} strokeWidth={2} aria-hidden="true" />
          <span>新建题库</span>
        </button>
      </div>
      <SelectField
        value={selectedBankId}
        options={existingBankOptions}
        onChange={onBankIdChange}
        ariaLabel={selectAriaLabel}
        testId={selectTestId}
      />
    </div>
  );
}

export function ImportBankModal({
  open,
  initialTab = "import",
  initialSourceMode = "direct",
  banks,
  defaultBankId = null,
  onClose,
  onImported,
}: ImportBankModalProps) {
  const viewport = useViewportMode();
  const [tab, setTab] = useState<ImportModalTab>(initialTab);
  const [sourceMode, setSourceMode] =
    useState<ImportSourceMode>(initialSourceMode);

  // 导入表单状态
  const [targetBankValue, setTargetBankValue] = useState<string>(
    defaultBankId || CREATE_NEW_BANK_VALUE
  );
  const [lastExistingImportBankId, setLastExistingImportBankId] = useState<
    string | null
  >(defaultBankId);
  const [newBankName, setNewBankName] = useState("");
  const [targetExamDate, setTargetExamDate] = useState("");
  const [source, setSource] = useState<"manual" | "linked">("manual");
  const [picked, setPicked] = useState("");
  const [scope, setScope] = useState<[string | null, LinkedExamCandidate[]]>([null, []]);
  const [syncing, setSyncing] = useState(false);
  const [loadingExams, setLoadingExams] = useState(false);
  const [revision, reload] = useState(0);
  const selected = scope[1].find(item => examKey(item.reference) === picked);
  const [formatHint, setFormatHint] = useState<ImportFormat>("auto");
  const [duplicateStrategy, setDuplicateStrategy] =
    useState<DuplicateStrategy>("skip");
  const [showImportMoreOptions, setShowImportMoreOptions] = useState(false);
  const [rawText, setRawText] = useState("");
  const [preview, setPreview] = useState<ImportPreviewResult | null>(null);
  const [warningsExpanded, setWarningsExpanded] = useState(false);
  const [previewing, setPreviewing] = useState(false);
  const [committing, setCommitting] = useState(false);
  const { noticeHost, setError: setFormError, setModalNotice } = useBankModalNotice(open);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const lastPreviewSigRef = useRef<string>("");

  // AI 提示词工坊状态（内嵌于「导入题库 -> AI 提示词」选择项中）
  const [prompts, setPrompts] = useState<AiPromptTemplate[]>([
    ...FALLBACK_AI_PROMPTS,
  ]);
  const [selectedPromptId, setSelectedPromptId] = useState<string>(
    FALLBACK_AI_PROMPTS[0]?.id ?? "raw-to-jsonl"
  );
  const [previewPromptOpen, setPreviewPromptOpen] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  // 手动建题状态
  const [manualBankValue, setManualBankValue] = useState<string>(
    defaultBankId || CREATE_NEW_BANK_VALUE
  );
  const [lastExistingManualBankId, setLastExistingManualBankId] = useState<
    string | null
  >(defaultBankId);
  const [createdBankFallback, setCreatedBankFallback] = useState<{
    id: string;
    name: string;
  } | null>(null);
  const [manualNewBankName, setManualNewBankName] = useState("");
  const [manualType, setManualType] = useState<QuestionType>("single_choice");
  const [manualTypeLabel, setManualTypeLabel] = useState("");
  const [manualChapter, setManualChapter] = useState("");
  const [manualSection, setManualSection] = useState("");
  const [manualStem, setManualStem] = useState("");
  const [manualOptions, setManualOptions] = useState<string[]>([
    "",
    "",
    "",
    "",
  ]);
  const [manualSingleAns, setManualSingleAns] = useState("A");
  const [manualMultiAns, setManualMultiAns] = useState<string[]>(["A", "B"]);
  const [manualTfAns, setManualTfAns] = useState(true);
  const [manualTextAns, setManualTextAns] = useState("");
  const [manualExplanation, setManualExplanation] = useState("");
  const [savingManual, setSavingManual] = useState(false);

  useEffect(() => {
    if (!open) return;
    setTab(initialTab);
    setSourceMode(initialSourceMode);
    setPreviewPromptOpen(false);
    setWarningsExpanded(false);
    setShowImportMoreOptions(false);
    setSource("manual");
    setPicked("");
    setScope([null, []]);
    setTargetBankValue(defaultBankId || CREATE_NEW_BANK_VALUE);
    setLastExistingImportBankId(defaultBankId);
    setManualBankValue(defaultBankId || CREATE_NEW_BANK_VALUE);
    setLastExistingManualBankId(defaultBankId);
    setCreatedBankFallback(null);
    setManualNewBankName("");
    setManualType("single_choice");
    setManualTypeLabel("");
    setManualChapter("");
    setManualSection("");
    setManualStem("");
    setManualOptions(["", "", "", ""]);
    setManualSingleAns("A");
    setManualMultiAns(["A", "B"]);
    setManualTfAns(true);
    setManualTextAns("");
    setManualExplanation("");
    setFormError(null);
    setModalNotice(null);
    lastPreviewSigRef.current = "";
    void listAiPrompts().then((res) => {
      if (res.ok && res.data && res.data.length > 0) {
        setPrompts(res.data);
        setSelectedPromptId((cur) =>
          res.data!.some((item) => item.id === cur) ? cur : res.data![0].id
        );
      }
    });
  }, [open, initialTab, initialSourceMode, defaultBankId]);

  const existingBankOptions = useMemo<SelectFieldOption[]>(() => {
    const opts = banks.map((b) => ({
      value: b.id,
      label: `${b.name}（${b.totalQuestions} 题）`,
    }));
    if (
      createdBankFallback &&
      !banks.some((b) => b.id === createdBankFallback.id)
    ) {
      opts.unshift({
        value: createdBankFallback.id,
        label: createdBankFallback.name,
      });
    }
    return opts;
  }, [banks, createdBankFallback]);

  const hasExistingBanks = existingBankOptions.length > 0;
  const isCreatingNew =
    !hasExistingBanks || targetBankValue === CREATE_NEW_BANK_VALUE;
  const isManualCreatingNew =
    !hasExistingBanks || manualBankValue === CREATE_NEW_BANK_VALUE;

  const pickExistingBankId = useCallback(
    (preferredId?: string | null) => {
      if (
        preferredId &&
        existingBankOptions.some((opt) => opt.value === preferredId)
      ) {
        return preferredId;
      }
      return existingBankOptions[0]?.value ?? CREATE_NEW_BANK_VALUE;
    },
    [existingBankOptions]
  );

  const linking = isCreatingNew && source === "linked";
  useEffect(() => {
    if (!open || !linking) return;
    let active = true;
    setLoadingExams(true);
    importExamCandidates().then(res => {
      if (!active) return;
      if (!res.ok || !res.data) {
        setScope([null, []]);
        setFormError(res.message || "读取考试失败");
        return;
      }
      if (scope[0] !== res.data[0]) setPicked("");
      setScope(res.data);
    }).catch(() => {
      if (active) {
        setScope([null, []]);
        setFormError("读取考试失败，请重试或改用手动日期");
      }
    }).finally(() => {
      if (active) setLoadingExams(false);
    });
    return () => { active = false; };
  }, [open, linking, revision]);

  const syncExams = async () => {
    setSyncing(true);
    try {
      const res = await syncBankExams(selected?.reference);
      if (!res.ok) setFormError(res.message || "同步失败，请重试");
      else {
        setModalNotice(res.message);
        reload(n => n + 1);
      }
    } catch {
      setFormError("同步失败，请重试或改用手动日期");
    } finally {
      setSyncing(false);
    }
  };

  const importMoreOptionsSummary = linking
    ? (selected ? "教务联动（" + selected.examDate + "）" : "更多选项（请选择考试）")
    : isCreatingNew
      ? targetExamDate
        ? `更多选项（考试日 ${targetExamDate}）`
        : "更多选项（目标考试日）"
      : duplicateStrategy === "overwrite_meta"
        ? "更多选项（重复题覆盖解析与章节）"
        : "更多选项（重复题默认跳过）";
  const sampleJsonl = prompts[0]?.sampleOutput ?? FALLBACK_AI_PROMPTS[0].sampleOutput;
  const promptSelectOptions = useMemo<SelectFieldOption[]>(
    () =>
      prompts.map((tpl) => ({
        value: tpl.id,
        label: tpl.title,
      })),
    [prompts]
  );
  const activePrompt =
    prompts.find((tpl) => tpl.id === selectedPromptId) ?? prompts[0] ?? null;

  const handleFileChange = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    try {
      const content = await file.text();
      setRawText(content);
      setPreview(null);
      setFormError(null);
      if (isCreatingNew && !newBankName.trim()) {
        const inferred = file.name.replace(/\.[^.]+$/, "").trim();
        if (inferred) setNewBankName(inferred);
      }
      await runPreview(content, formatHint, isCreatingNew ? undefined : targetBankValue);
    } catch {
      setFormError("读取所选文件失败，请确认文件为 UTF-8 文本格式");
    }
  };

  const handlePasteClipboard = async () => {
    const clip = await readTextFromClipboard();
    if (!clip || !clip.trim()) {
      setFormError("剪贴板为空或当前环境未授予自动读取权限，请直接在下方文本框中粘贴");
      return;
    }
    setRawText(clip);
    setPreview(null);
    setFormError(null);
    await runPreview(clip, formatHint, isCreatingNew ? undefined : targetBankValue);
  };

  const runPreview = useCallback(
    async (
      content = rawText,
      hint = formatHint,
      targetId = isCreatingNew ? undefined : targetBankValue,
      silentEmpty = false
    ) => {
      if (!content.trim()) {
        if (!silentEmpty) {
          setFormError("请先粘贴题库内容或选择导入文件");
        }
        return;
      }
      const sig = `${hint}|${targetId ?? ""}|${content}`;
      lastPreviewSigRef.current = sig;
      setPreviewing(true);
      setFormError(null);
      try {
        const res = await previewBankImport({
          rawText: content,
          formatHint: hint,
          targetBankId: targetId,
        });
        if (res.ok && res.data) {
          setPreview(res.data);
          setWarningsExpanded(false);
          if (
            isCreatingNew &&
            !newBankName.trim() &&
            res.data.suggestedBankName
          ) {
            setNewBankName(res.data.suggestedBankName);
          }
        } else {
          setPreview(null);
          setFormError(res.message || "预检未能识别有效题目");
        }
      } finally {
        setPreviewing(false);
      }
    },
    [rawText, formatHint, isCreatingNew, targetBankValue, newBankName]
  );

  // 文本粘贴或编辑后自动防抖预检（已有相同签名时避免重复调用）
  useEffect(() => {
    if (!open || tab !== "import") return;
    const trimmed = rawText.trim();
    if (!trimmed) return;
    const targetId = isCreatingNew ? undefined : targetBankValue;
    const sig = `${formatHint}|${targetId ?? ""}|${rawText}`;
    if (lastPreviewSigRef.current === sig) return;
    const timer = window.setTimeout(() => {
      void runPreview(rawText, formatHint, targetId, true);
    }, 450);
    return () => window.clearTimeout(timer);
  }, [open, tab, rawText, formatHint, isCreatingNew, targetBankValue, runPreview]);

  const handleCommitImport = async () => {
    if (committing) return;
    if (!rawText.trim()) {
      setFormError("请先粘贴题库内容或选择文件");
      return;
    }
    if (isCreatingNew && !newBankName.trim()) {
      setFormError(hasExistingBanks ? "请填写新题库名称" : "请填写题库名称");
      return;
    }
    if (linking && (loadingExams || syncing || !selected || !scope[0])) {
      setFormError("请选择教务考试，或改为手动设置");
      setShowImportMoreOptions(true);
      return;
    }
    setCommitting(true);
    setFormError(null);
    try {
      const res = await commitBankImport({
        bankId: isCreatingNew ? undefined : targetBankValue,
        newBankName: isCreatingNew ? newBankName.trim() : undefined,
        linkedExam: linking ? selected?.reference : undefined,
        examAccountKey: linking ? scope[0] ?? undefined : undefined,
        targetExamDate: isCreatingNew && !linking && targetExamDate.trim() ? targetExamDate.trim() : undefined,
        rawText,
        formatHint,
        duplicateStrategy,
      });
      if (res.ok && res.data) {
        setRawText("");
        setPreview(null);
        setNewBankName("");
        setTargetExamDate("");
        onImported({
          bankId: res.data.bankId,
          bankName: res.data.bankName,
          message: res.message || `已导入 ${res.data.insertedCount} 道题目`,
        });
        onClose();
      } else {
        if (linking) reload(n => n + 1);
        setFormError(res.message || "导入题库失败");
      }
    } catch {
      setFormError("导入失败，请检查题库后重试");
    } finally {
      setCommitting(false);
    }
  };

  const handleCopyPrompt = async (tpl: AiPromptTemplate) => {
    const ok = await copyTextToClipboard(tpl.prompt);
    if (ok) {
      setCopiedId(tpl.id);
      window.setTimeout(() => {
        setCopiedId((cur) => (cur === tpl.id ? null : cur));
      }, 2000);
      setFormError(null);
      setModalNotice(
        `已复制「${tpl.title}」提示词，发给任意 AI 后粘贴结果即可导入`
      );
    } else {
      setFormError("复制失败，请展开提示词手动全选复制");
    }
  };

  const handleDownloadSample = () => {
    const ok = triggerTextFileDownload(
      "SuperWZBC-标准示例格式.jsonl",
      `${sampleJsonl}\n`
    );
    if (ok) {
      setFormError(null);
      setModalNotice("已下载标准 JSONL 格式示例文件");
    } else {
      void copyTextToClipboard(sampleJsonl).then((copied) => {
        if (copied) {
          setFormError(null);
          setModalNotice("已将标准 JSONL 格式示例复制到剪贴板");
        } else {
          setFormError("当前环境无法下载示例文件");
        }
      });
    }
  };

  const handleSaveManual = async (keepOpen = false) => {
    if (savingManual) return;
    if (!manualStem.trim()) {
      setFormError("请填写题干内容");
      return;
    }
    if (isManualCreatingNew && !manualNewBankName.trim()) {
      setFormError(hasExistingBanks ? "请填写新题库名称" : "请填写题库名称");
      return;
    }

    let options: QuestionOption[] | undefined;
    let answer: QuestionAnswer;

    if (manualType === "single_choice" || manualType === "multiple_choice") {
      options = manualOptions
        .map((text, idx) => ({
          key: CHOICE_LETTERS[idx] ?? String(idx + 1),
          text: text.trim(),
        }))
        .filter((opt) => opt.text.length > 0);
      if (options.length < 2) {
        setFormError("选择题至少需要填写 2 个非空选项");
        return;
      }
      const validKeys = new Set(options.map((o) => o.key));
      if (manualType === "single_choice") {
        if (!validKeys.has(manualSingleAns)) {
          setFormError(`所选答案 ${manualSingleAns} 对应选项为空，请填写该选项或改选其他答案`);
          return;
        }
        answer = { kind: "single", choice: manualSingleAns };
      } else {
        const cleanedMulti = manualMultiAns.filter((k) => validKeys.has(k));
        if (cleanedMulti.length === 0 || cleanedMulti.length !== manualMultiAns.length) {
          setFormError("多选题勾选的正确答案必须全部对应已填写的非空选项");
          return;
        }
        answer = { kind: "multiple", choices: [...cleanedMulti].sort() };
      }
    } else if (manualType === "true_false") {
      answer = { kind: "true_false", value: manualTfAns };
    } else if (manualType === "fill_blank") {
      const slots = manualTextAns
        .split(/[；;\n]/)
        .map((s) =>
          s
            .split("|")
            .map((a) => a.trim())
            .filter(Boolean)
        )
        .filter((arr) => arr.length > 0);
      if (slots.length === 0) {
        setFormError("请填写填空题标准答案（多空用分号分隔）");
        return;
      }
      answer = { kind: "fill_blank", blanks: slots };
    } else {
      if (!manualTextAns.trim()) {
        setFormError("请填写参考答案");
        return;
      }
      answer = { kind: "text", text: manualTextAns.trim() };
    }

    setSavingManual(true);
    setFormError(null);
    try {
      const res = await upsertQuestion({
        bankId: isManualCreatingNew ? undefined : manualBankValue,
        newBankName: isManualCreatingNew ? manualNewBankName.trim() : undefined,
        questionType: manualType,
        typeLabel: manualTypeLabel.trim() || undefined,
        chapter: manualChapter.trim() || undefined,
        section: manualSection.trim() || undefined,
        stem: manualStem.trim(),
        options,
        answer,
        explanation: manualExplanation.trim() || undefined,
      });
      if (res.ok && res.data) {
        setManualStem("");
        setManualOptions(Array.from({ length: manualOptions.length }, () => ""));
        setManualTextAns("");
        setManualExplanation("");
        if (keepOpen) {
          // 连续录题：保留所属题库（若为新建则自动切换至刚创建的库）、题型与章节
          const savedBankName =
            res.data.bankName || manualNewBankName.trim() || "题库";
          setCreatedBankFallback({ id: res.data.bankId, name: savedBankName });
          setManualBankValue(res.data.bankId);
          setLastExistingManualBankId(res.data.bankId);
          setManualNewBankName("");
          setModalNotice("已保存 1 道题，可继续录入下一题");
          onImported({
            bankId: res.data.bankId,
            bankName: savedBankName,
            message: "已新增 1 道题目",
            stayOpen: true,
          });
        } else {
          onImported({
            bankId: res.data.bankId,
            bankName: res.data.bankName || manualNewBankName.trim() || "题库",
            message: "已新增 1 道题目",
          });
          onClose();
        }
      } else {
        setFormError(res.message || "保存题目失败");
      }
    } finally {
      setSavingManual(false);
    }
  };

  const busy = committing || savingManual;

  return (
    <ModalSheet
      open={open}
      onClose={() => {
        if (!busy) onClose();
      }}
      disableDismiss={busy}
      labelledBy="qb-import-modal-title"
      panelTestId="qb-import-modal"
      variant={viewport === "mobile" ? "sheet" : "dialog"}
    >
      <div className="shared-modal__head" ref={noticeHost}>
        <div className="shared-modal__head-text">
          <h2 id="qb-import-modal-title" className="shared-modal__title">
            导入与建题
          </h2>
          <p className="shared-modal__subtitle">
            支持规范文本直导、AI 生成的 JSONL 增量导入或手动录题
          </p>
        </div>
        <button
          type="button"
          className="shared-modal__close"
          disabled={busy}
          onClick={onClose}
          aria-label="关闭导入弹窗"
        >
          <X size={18} strokeWidth={1.9} aria-hidden="true" />
        </button>
      </div>

      <div
        className="qb-segmented qb-segmented--two"
        role="tablist"
        aria-label="导入与建题方式"
      >
        <button
          type="button"
          role="tab"
          aria-selected={tab === "import"}
          className={`qb-segmented__btn${tab === "import" ? " is-active" : ""}`}
          onClick={() => {
            setTab("import");
            setFormError(null);
          }}
          data-testid="qb-import-tab-import"
        >
          导入题库
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "manual"}
          className={`qb-segmented__btn${tab === "manual" ? " is-active" : ""}`}
          onClick={() => {
            setTab("manual");
            setFormError(null);
          }}
          data-testid="qb-import-tab-manual"
        >
          手动建题
        </button>
      </div>

      <div className="shared-modal__scroll">
        {tab === "import" && (
          <div className="qb-modal-stack">
            <div className="qb-field">
              <span className="qb-field__label">导入方式</span>
              <div
                className="qb-source-picker"
                role="radiogroup"
                aria-label="选择题库导入方式"
              >
                <button
                  type="button"
                  role="radio"
                  aria-checked={sourceMode === "direct"}
                  className={`qb-source-option${sourceMode === "direct" ? " is-active" : ""}`}
                  onClick={() => {
                    setSourceMode("direct");
                    setFormError(null);
                  }}
                  data-testid="qb-import-source-direct"
                >
                  <span className="qb-source-option__title">直接导入</span>
                  <span className="qb-source-option__sub">
                    文本 / JSONL / 文件
                  </span>
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={sourceMode === "ai"}
                  className={`qb-source-option${sourceMode === "ai" ? " is-active" : ""}`}
                  onClick={() => {
                    setSourceMode("ai");
                    setFormError(null);
                  }}
                  data-testid="qb-import-source-ai"
                >
                  <span className="qb-source-option__title">
                    <Sparkles size={13} strokeWidth={2} aria-hidden="true" />
                    <span>AI 提示词</span>
                  </span>
                  <span className="qb-source-option__sub">
                    复制模板让 AI 转题
                  </span>
                </button>
              </div>
            </div>

            {sourceMode === "ai" && activePrompt && (
              <div
                className="qb-ai-helper-box"
                data-testid="qb-ai-prompt-panel"
              >
                <div className="qb-ai-helper-box__head">
                  <span className="qb-ai-helper-box__step">
                    第 1 步 · 选择并复制提示词
                  </span>
                  <span className="qb-ai-helper-box__hint">
                    发给任意 AI 后将结果粘贴到下方
                  </span>
                </div>

                <SelectField
                  value={activePrompt.id}
                  options={promptSelectOptions}
                  onChange={(val) => {
                    setSelectedPromptId(val);
                    setPreviewPromptOpen(false);
                  }}
                  ariaLabel="选择 AI 提示词场景"
                  testId="qb-ai-prompt-select"
                />

                <p className="qb-prompt-card__sub">{activePrompt.subtitle}</p>

                <div className="qb-inline-actions">
                  <button
                    type="button"
                    className="qb-light-btn"
                    onClick={() => void handleCopyPrompt(activePrompt)}
                    data-testid={`qb-copy-prompt-${activePrompt.id}`}
                  >
                    {copiedId === activePrompt.id ? (
                      <Check size={14} strokeWidth={2.1} aria-hidden="true" />
                    ) : (
                      <Copy size={14} strokeWidth={1.9} aria-hidden="true" />
                    )}
                    <span>
                      {copiedId === activePrompt.id ? "已复制提示词" : "复制提示词"}
                    </span>
                  </button>
                  <button
                    type="button"
                    className="btn-ghost"
                    onClick={() => setPreviewPromptOpen((v) => !v)}
                    data-testid="qb-ai-prompt-preview-toggle"
                  >
                    <span>{previewPromptOpen ? "收起全文" : "预览全文"}</span>
                  </button>
                </div>

                {previewPromptOpen && (
                  <pre className="qb-prompt-code">{activePrompt.prompt}</pre>
                )}
              </div>
            )}

            <TargetBankField
              existingBankOptions={existingBankOptions}
              isCreatingNew={isCreatingNew}
              selectedBankId={targetBankValue}
              newBankName={newBankName}
              existingLabel="目标题库"
              inputId="qb-new-bank-name"
              inputPlaceholder="如：计算机组成原理"
              inputTestId="qb-import-bank-name"
              selectTestId="qb-import-target-select"
              toggleTestId="qb-import-target-mode-toggle"
              selectAriaLabel="选择目标题库"
              onBankIdChange={(val) => {
                setTargetBankValue(val);
                setLastExistingImportBankId(val);
                setPreview(null);
                setFormError(null);
              }}
              onNewBankNameChange={setNewBankName}
              onSwitchToCreate={() => {
                setTargetBankValue(CREATE_NEW_BANK_VALUE);
                setPreview(null);
                setFormError(null);
              }}
              onSwitchToExisting={() => {
                const nextId = pickExistingBankId(lastExistingImportBankId);
                setTargetBankValue(nextId);
                if (nextId !== CREATE_NEW_BANK_VALUE) {
                  setLastExistingImportBankId(nextId);
                }
                setPreview(null);
                setFormError(null);
              }}
            />

            <div className="qb-field">
              <div className="qb-section-head">
                <label className="qb-field__label" htmlFor="qb-import-textarea">
                  {sourceMode === "ai" ? "第 2 步 · 粘贴结果" : "题库内容"}
                </label>
                <SelectField
                  value={formatHint}
                  options={FORMAT_OPTIONS}
                  size="sm"
                  onChange={(val) => {
                    setFormatHint(val as ImportFormat);
                    setPreview(null);
                  }}
                  ariaLabel="导入格式"
                />
              </div>

              <div className="qb-inline-actions">
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".txt,.md,.json,.jsonl,.csv,text/plain,application/json"
                  style={{ display: "none" }}
                  onChange={(e) => void handleFileChange(e)}
                />
                <button
                  type="button"
                  className="qb-light-btn"
                  onClick={() => fileInputRef.current?.click()}
                  data-testid="qb-import-file-btn"
                >
                  <FileUp size={14} strokeWidth={1.9} aria-hidden="true" />
                  <span>选择文件</span>
                </button>
                <button
                  type="button"
                  className="qb-light-btn"
                  onClick={() => void handlePasteClipboard()}
                  data-testid="qb-import-paste-btn"
                >
                  <ClipboardPaste size={14} strokeWidth={1.9} aria-hidden="true" />
                  <span>粘贴剪贴板</span>
                </button>
                <button
                  type="button"
                  className="qb-light-btn"
                  onClick={handleDownloadSample}
                >
                  <Download size={14} strokeWidth={1.9} aria-hidden="true" />
                  <span>示例格式</span>
                </button>
                <button
                  type="button"
                  className="qb-light-btn"
                  disabled={previewing || !rawText.trim()}
                  onClick={() => void runPreview()}
                  data-testid="qb-import-preview-btn"
                >
                  <span>{previewing ? "预检中..." : "预检解析"}</span>
                </button>
              </div>

              <textarea
                id="qb-import-textarea"
                className="qb-textarea qb-textarea--code"
                placeholder={
                  sourceMode === "ai"
                    ? "将 AI 输出的 JSONL 粘贴到此处即可预检或导入（长文档被截断也能自动忽略末尾残行，支持分批追加）"
                    : "在此粘贴 AI 生成的 JSONL 内容，或直接粘贴规范中文题库文本（如《计算机组成原理题库》）"
                }
                value={rawText}
                onChange={(e) => {
                  setRawText(e.target.value);
                  setPreview(null);
                }}
                data-testid="qb-import-textarea"
              />
            </div>

            {preview && (
              <div className="qb-preview-box" data-testid="qb-import-preview-box">
                <div className="qb-preview-stats tabular">
                  <span className="qb-pill qb-pill--notice">
                    {IMPORT_FORMAT_LABELS[preview.detectedFormat]}
                  </span>
                  <strong>共识别 {preview.validCount} 题</strong>
                  {preview.duplicateInTargetBank > 0 && (
                    <span>· 与目标库重复 {preview.duplicateInTargetBank} 题</span>
                  )}
                  {preview.duplicateInPayload > 0 && (
                    <span>· 文本内去重 {preview.duplicateInPayload} 题</span>
                  )}
                </div>

                {preview.truncatedTailIgnored && (
                  <p className="qb-prompt-card__sub">
                    已自动忽略末尾被 AI 截断的不完整行，前面 {preview.validCount} 题均可正常导入；导入后可让 AI 从下一题继续输出再追加。
                  </p>
                )}

                <div className="qb-inline-actions">
                  {preview.typeCounts.map((tc) => (
                    <span key={tc.label} className="qb-pill tabular">
                      {tc.label} {tc.count}
                    </span>
                  ))}
                </div>

                {preview.warnings.length > 0 && (
                  <div
                    className="qb-preview-warnings"
                    data-testid="qb-import-warnings"
                  >
                    <div className="qb-preview-warnings__head">
                      <AlertTriangle
                        size={13}
                        strokeWidth={2}
                        aria-hidden="true"
                      />
                      <span className="tabular">
                        解析提醒（{preview.warnings.length} 条）
                      </span>
                    </div>
                    <ul className="qb-preview-warnings__list">
                      {(warningsExpanded
                        ? preview.warnings
                        : preview.warnings.slice(0, 3)
                      ).map((w, idx) => (
                        <li key={idx}>{w}</li>
                      ))}
                    </ul>
                    {preview.warnings.length > 3 && (
                      <button
                        type="button"
                        className="btn-ghost"
                        onClick={() => setWarningsExpanded((v) => !v)}
                      >
                        {warningsExpanded
                          ? "收起提醒"
                          : `展开全部 ${preview.warnings.length} 条提醒`}
                      </button>
                    )}
                  </div>
                )}

                {preview.sampleQuestions.length > 0 && (
                  <div className="qb-preview-samples">
                    {preview.sampleQuestions.map((sq, idx) => (
                      <div key={idx} className="qb-preview-sample">
                        {idx + 1}. [{getQuestionTypeDisplayLabel(sq)}]{" "}
                        {sq.stem.length > 68 ? `${sq.stem.slice(0, 68)}…` : sq.stem}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            <div
              className="qb-more-options"
              data-testid="qb-import-more-options"
            >
              <button
                type="button"
                className="qb-more-options__toggle"
                aria-expanded={showImportMoreOptions}
                onClick={() => setShowImportMoreOptions((v) => !v)}
                data-testid="qb-import-more-options-toggle"
              >
                <span>{importMoreOptionsSummary}</span>
                {showImportMoreOptions ? (
                  <ChevronUp size={14} strokeWidth={2} aria-hidden="true" />
                ) : (
                  <ChevronDown size={14} strokeWidth={2} aria-hidden="true" />
                )}
              </button>
              {showImportMoreOptions && (
                <div
                  className="qb-more-options__body"
                  data-testid="qb-import-more-options-panel"
                >
                  {isCreatingNew ? (
                    <div className="qb-field">
                      <BankExamField importing
                        source={source} setSource={setSource}
                        targetExamDate={targetExamDate} setTargetExamDate={setTargetExamDate}
                        picked={picked} setPicked={setPicked}
                        linkedExamCandidates={scope[1]}
                        syncing={syncing} saving={committing || loadingExams} handleSync={syncExams}
                      />
                    </div>
                  ) : (
                    <div className="qb-field">
                      <label className="qb-field__label">重复题处理</label>
                      <SelectField
                        value={duplicateStrategy}
                        options={DUPLICATE_OPTIONS}
                        onChange={(val) =>
                          setDuplicateStrategy(val as DuplicateStrategy)
                        }
                        ariaLabel="重复题处理策略"
                        testId="qb-import-duplicate-select"
                      />
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        )}

        {tab === "manual" && (
          <div className="qb-modal-stack">
            <TargetBankField
              existingBankOptions={existingBankOptions}
              isCreatingNew={isManualCreatingNew}
              selectedBankId={manualBankValue}
              newBankName={manualNewBankName}
              existingLabel="所属题库"
              inputId="qb-manual-bank-name"
              inputPlaceholder="如：操作系统期末重点"
              inputTestId="qb-manual-bank-name"
              selectTestId="qb-manual-target-select"
              toggleTestId="qb-manual-target-mode-toggle"
              selectAriaLabel="选择所属题库"
              onBankIdChange={(val) => {
                setManualBankValue(val);
                setLastExistingManualBankId(val);
                setFormError(null);
              }}
              onNewBankNameChange={setManualNewBankName}
              onSwitchToCreate={() => {
                setManualBankValue(CREATE_NEW_BANK_VALUE);
                setFormError(null);
              }}
              onSwitchToExisting={() => {
                const nextId = pickExistingBankId(lastExistingManualBankId);
                setManualBankValue(nextId);
                if (nextId !== CREATE_NEW_BANK_VALUE) {
                  setLastExistingManualBankId(nextId);
                }
                setFormError(null);
              }}
            />

            <div className="qb-field">
              <label className="qb-field__label">答题交互</label>
              <SelectField
                value={manualType}
                options={QUESTION_TYPE_SELECT_OPTIONS}
                onChange={(val) => {
                  const nextType = val as QuestionType;
                  setManualType(nextType);
                  setManualTypeLabel("");
                }}
                ariaLabel="选择答题交互类型"
              />
            </div>

            <div className="qb-field">
              <label className="qb-field__label" htmlFor="qb-manual-type-label">
                题型名称（选填，留空默认「{QUESTION_TYPE_LABELS[manualType]}」）
              </label>
              <input
                id="qb-manual-type-label"
                type="text"
                className="qb-input"
                placeholder={`如：${TYPE_LABEL_SUGGESTIONS[manualType].slice(0, 3).join(" / ")}`}
                value={manualTypeLabel}
                onChange={(e) => setManualTypeLabel(e.target.value)}
                data-testid="qb-manual-type-label"
              />
              <div className="qb-filter-row">
                {TYPE_LABEL_SUGGESTIONS[manualType].map((preset) => (
                  <button
                    key={preset}
                    type="button"
                    className={`qb-chip-btn${manualTypeLabel === preset ? " is-active" : ""}`}
                    onClick={() =>
                      setManualTypeLabel((cur) =>
                        cur === preset ? "" : preset
                      )
                    }
                  >
                    {preset}
                  </button>
                ))}
              </div>
            </div>

            <div className="qb-field">
              <label className="qb-field__label" htmlFor="qb-manual-stem">
                题干
              </label>
              <textarea
                id="qb-manual-stem"
                className="qb-textarea"
                placeholder="输入题目题干内容"
                value={manualStem}
                onChange={(e) => setManualStem(e.target.value)}
              />
            </div>

            {(manualType === "single_choice" ||
              manualType === "multiple_choice") && (
              <div className="qb-field">
                <div className="qb-section-head">
                  <label className="qb-field__label">选项与正确答案</label>
                  {manualOptions.length < CHOICE_LETTERS.length && (
                    <button
                      type="button"
                      className="btn-ghost"
                      onClick={() => setManualOptions((prev) => [...prev, ""])}
                      data-testid="qb-manual-add-option"
                    >
                      <Plus size={13} strokeWidth={2} aria-hidden="true" />
                      <span>添加选项</span>
                    </button>
                  )}
                </div>
                {manualOptions.map((optText, idx) => {
                  const letter = CHOICE_LETTERS[idx] ?? String(idx + 1);
                  const checked =
                    manualType === "single_choice"
                      ? manualSingleAns === letter
                      : manualMultiAns.includes(letter);
                  return (
                    <div key={letter} className="qb-option-edit-row">
                      <button
                        type="button"
                        className={`qb-chip-btn${checked ? " is-active" : ""}`}
                        onClick={() => {
                          if (manualType === "single_choice") {
                            setManualSingleAns(letter);
                          } else {
                            setManualMultiAns((prev) =>
                              prev.includes(letter)
                                ? prev.filter((x) => x !== letter)
                                : [...prev, letter]
                            );
                          }
                        }}
                      >
                        {letter}
                      </button>
                      <input
                        type="text"
                        className="qb-input"
                        placeholder={`选项 ${letter}`}
                        value={optText}
                        onChange={(e) => {
                          const next = [...manualOptions];
                          next[idx] = e.target.value;
                          setManualOptions(next);
                        }}
                      />
                      {manualOptions.length > 2 && (
                        <button
                          type="button"
                          className="qb-icon-btn"
                          aria-label={`移除选项 ${letter}`}
                          onClick={() => {
                            const next = manualOptions.filter((_, i) => i !== idx);
                            setManualOptions(next);
                            setManualSingleAns(prev => remapChoice(prev, idx));
                            setManualMultiAns(prev => remapMultiple(prev, idx));
                          }}
                        >
                          <X size={13} strokeWidth={2} aria-hidden="true" />
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            )}

            {manualType === "true_false" && (
              <div className="qb-field">
                <label className="qb-field__label">正确答案</label>
                <div className="qb-inline-actions">
                  <button
                    type="button"
                    className={`qb-chip-btn${manualTfAns ? " is-active" : ""}`}
                    onClick={() => setManualTfAns(true)}
                  >
                    正确
                  </button>
                  <button
                    type="button"
                    className={`qb-chip-btn${!manualTfAns ? " is-active" : ""}`}
                    onClick={() => setManualTfAns(false)}
                  >
                    错误
                  </button>
                </div>
              </div>
            )}

            {(manualType === "fill_blank" || manualType === "open_ended") && (
              <div className="qb-field">
                <label className="qb-field__label" htmlFor="qb-manual-ans">
                  {manualType === "fill_blank"
                    ? "标准答案（多空用分号 ; 隔开，同义词用 | 隔开）"
                    : "参考答案"}
                </label>
                <textarea
                  id="qb-manual-ans"
                  className="qb-textarea"
                  placeholder={
                    manualType === "fill_blank"
                      ? "例如：正;负"
                      : "输入参考答案、要点或解题步骤"
                  }
                  value={manualTextAns}
                  onChange={(e) => setManualTextAns(e.target.value)}
                />
              </div>
            )}

            <div className="qb-field-row">
              <div className="qb-field">
                <label className="qb-field__label" htmlFor="qb-manual-ch">
                  所属章（选填）
                </label>
                <input
                  id="qb-manual-ch"
                  type="text"
                  className="qb-input"
                  placeholder="如：第1章 概论"
                  value={manualChapter}
                  onChange={(e) => setManualChapter(e.target.value)}
                />
              </div>
              <div className="qb-field">
                <label className="qb-field__label" htmlFor="qb-manual-sec">
                  知识点小节（选填）
                </label>
                <input
                  id="qb-manual-sec"
                  type="text"
                  className="qb-input"
                  placeholder="如：补码运算"
                  value={manualSection}
                  onChange={(e) => setManualSection(e.target.value)}
                />
              </div>
            </div>

            <div className="qb-field">
              <label className="qb-field__label" htmlFor="qb-manual-expl">
                解析（选填）
              </label>
              <textarea
                id="qb-manual-expl"
                className="qb-textarea"
                placeholder="输入解题思路或易错提醒"
                value={manualExplanation}
                onChange={(e) => setManualExplanation(e.target.value)}
              />
            </div>
          </div>
        )}
      </div>

      {tab === "import" && (
        <div className="qb-modal-footer">
          <button
            type="button"
            className="btn-secondary"
            disabled={committing}
            onClick={onClose}
          >
            取消
          </button>
          <button
            type="button"
            className="btn-primary"
            disabled={committing || !rawText.trim() || (linking && (loadingExams || syncing))}
            onClick={() => void handleCommitImport()}
            data-testid="qb-import-commit-btn"
          >
            {committing
              ? "导入中..."
              : preview
                ? `确认导入（${preview.validCount} 题）`
                : "开始导入"}
          </button>
        </div>
      )}

      {tab === "manual" && (
        <div className="qb-modal-footer">
          <button
            type="button"
            className="btn-secondary"
            disabled={savingManual}
            onClick={() => void handleSaveManual(true)}
            data-testid="qb-manual-save-continue-btn"
          >
            保存并继续
          </button>
          <button
            type="button"
            className="btn-primary"
            disabled={savingManual}
            onClick={() => void handleSaveManual(false)}
            data-testid="qb-manual-save-btn"
          >
            {savingManual ? "保存中..." : "保存题目"}
          </button>
        </div>
      )}
    </ModalSheet>
  );
}
