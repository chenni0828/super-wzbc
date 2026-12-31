import { QuestionFilterButtons } from "./QuestionFilterButtons";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  BookOpen,
  ChartNoAxesCombined,
  ChevronLeft,
  ChevronRight,
  Pencil,
  Play,
  Plus,
  Search,
  Star,
  X,
} from "lucide-react";
import { useViewportMode } from "../../platform/viewport";
import { EmptyStateCard } from "../../shared/EmptyStateCard";
import { FloatingNotice } from "../../shared/FloatingNotice";
import { BankNoticeContext, useBankNotice } from "./useBankNotice";
import { ModalSheet } from "../../shared/ModalSheet";
import { SelectField, type SelectFieldOption } from "../../shared/SelectField";
import {
  readMemorySnapshot,
  writeMemorySnapshot,
} from "../../shared/snapshotCache";
import { getShanghaiDateKey } from "../../shared/time";
import { useStudyDay } from "./useStudyDay";
import {
  abandonMockExam,
  abandonPracticeSession,
  getMockExamDetail,
  getQuestionBankDetail,
  listOfficialBanks,
  listQuestionBanks,
  searchQuestions,
  startMockExam,
  startOrResumePractice,
  toggleQuestionFavorite,
  updateQuestionNote,
} from "./api";
import { BankWorkspaceView } from "./BankWorkspaceView";
import { BankLearningAnalysisView } from "./BankLearningAnalysisView";
import { ExamSessionView } from "./ExamSessionView";
import { ImportBankModal, type ImportModalTab } from "./ImportBankModal";
import { OfficialBankTab } from "./OfficialBankTab";
import {
  computeLegacyOfficialBankPrefix,
  applyOfficialBank,
  prepareOfficialBank,
  type PreparedOfficialBank,
  formatOfficialBytes,
  matchLocalOfficialBanks,
  QB_OFFICIAL_CATALOG_CACHE_KEY,
  resolveOfficialBankInstallState,
  syncOfficialBankMetadataOnly,
} from "./officialBankFlow";
import { PracticeSessionView } from "./PracticeSessionView";
import { discardScratchpads } from "./scratchpad/useScratchpadBook";
import { QuestionEditModal } from "./QuestionEditModal";
import {
  formatQuestionAnswerText,
  getQuestionTypeDisplayLabel,
  QUESTION_TYPE_INTERACTION_LABELS,
  QUESTION_TYPE_ORDER,
  type BankDetailResponse,
  type ExamConfigInput,
  type ExamSessionDetail,
  type OfficialBankCatalogResponse,
  type PracticeFilter,
  type PracticeMode,
  type PracticeSessionDetail,
  type PublicOfficialBankItem,
  type QuestionBankSummary,
  type QuestionItem,
  type QuestionType,
} from "./types";
import { SCHOOL_MANIFEST } from "../../platform/schoolConfig";
import {
  formatDailyTaskCounts,
  invalidateQuestionBankSnapshots,
  QB_BANKS_CACHE_KEY,
} from "./useQuestionBankEntryStatus";
import "./questionBank.css";

interface QuestionBankPageProps {
  refreshKey?: number;
  initialBankId?: string | null;
  showBackButton?: boolean;
  backLabel?: string;
  onSubViewActiveChange?: (inSubView: boolean) => void;
  onBack: () => void;
}

type OverviewTab = "banks" | "cloud" | "search";

interface PendingOfficialUpdate {
  item: PublicOfficialBankItem;
  localBank: QuestionBankSummary;
  mode: "content" | "meta";
  prepared?: PreparedOfficialBank;
}

type ActiveScreen =
  | { kind: "overview" }
  | { kind: "workspace"; bankId: string }
  | { kind: "analysis"; bankId: string }
  | {
      kind: "practice";
      bankId: string;
      returnTo: "workspace" | "overview";
      session: PracticeSessionDetail;
    }
  | { kind: "exam"; bankId: string; exam: ExamSessionDetail };

const SEARCH_PAGE_SIZE = 50;

export function QuestionBankPage({
  refreshKey = 0,
  initialBankId = null,
  showBackButton = true,
  backLabel = "功能",
  onSubViewActiveChange,
  onBack,
}: QuestionBankPageProps) {
  const viewport = useViewportMode();
  const [screen, setScreen] = useState<ActiveScreen>(() =>
    initialBankId
      ? { kind: "workspace", bankId: initialBankId }
      : { kind: "overview" }
  );
  const [overviewTab, setOverviewTab] = useState<OverviewTab>("banks");

  const [banks, setBanks] = useState<QuestionBankSummary[]>(
    () =>
      readMemorySnapshot<QuestionBankSummary[]>(QB_BANKS_CACHE_KEY, refreshKey) ??
      []
  );
  const [loadingBanks, setLoadingBanks] = useState(() => banks.length === 0);
  const [banksError, setBanksError] = useState<string | null>(null);

  // 云题库公开目录（仅在用户切入云题库分段或手动刷新时拉取，避免常规本地刷题消耗额度）
  const [officialCatalog, setOfficialCatalog] =
    useState<OfficialBankCatalogResponse | null>(() =>
      readMemorySnapshot<OfficialBankCatalogResponse>(
        QB_OFFICIAL_CATALOG_CACHE_KEY
      )
    );
  const [loadingOfficial, setLoadingOfficial] = useState(false);
  const [officialError, setOfficialError] = useState<string | null>(null);
  const [officialBusyItemId, setOfficialBusyItemId] = useState<string | null>(
    null
  );
  const [officialBusyLabel, setOfficialBusyLabel] = useState<string | null>(
    null
  );
  const [legacyOfficialPrefixes, setLegacyOfficialPrefixes] = useState<
    Record<string, string>
  >({});
  const [pendingOfficialUpdate, setPendingOfficialUpdate] =
    useState<PendingOfficialUpdate | null>(null);
  const [removeObsoleteOfficial, setRemoveObsoleteOfficial] = useState(false);
  const officialPreview = pendingOfficialUpdate?.prepared?.preview;
  const officialCatalogSeqRef = useRef(0);

  // 工作台详情
  const [workspaceDetail, setWorkspaceDetail] =
    useState<BankDetailResponse | null>(null);
  const [loadingWorkspace, setLoadingWorkspace] = useState(
    () => Boolean(initialBankId)
  );
  const [workspaceError, setWorkspaceError] = useState<string | null>(null);

  // 导入弹窗（AI 提示词内嵌于导入方式中）
  const [importOpen, setImportOpen] = useState(false);
  const [importInitialTab, setImportInitialTab] =
    useState<ImportModalTab>("import");
  const [importDefaultBankId, setImportDefaultBankId] = useState<string | null>(
    null
  );

  // 全库 FTS5 搜题状态
  const [searchQuery, setSearchQuery] = useState("");
  const [searchBankId, setSearchBankId] = useState("");
  const [searchType, setSearchType] = useState("");
  const [searchWrongOnly, setSearchWrongOnly] = useState(false);
  const [searchFavOnly, setSearchFavOnly] = useState(false);
  const [searchResults, setSearchResults] = useState<QuestionItem[]>([]);
  const [searchTotalMatched, setSearchTotalMatched] = useState(0);
  const [searching, setSearching] = useState(false);
  const [loadingMoreSearch, setLoadingMoreSearch] = useState(false);
  const [hasSearched, setHasSearched] = useState(false);
  const [inspectedQuestion, setInspectedQuestion] =
    useState<QuestionItem | null>(null);
  const [editingSearchQuestion, setEditingSearchQuestion] =
    useState<QuestionItem | null>(null);
  const [inspectNoteDraft, setInspectNoteDraft] = useState("");
  const [savingInspectNote, setSavingInspectNote] = useState(false);

  // 同页唯一顶部悬浮通知
  const { notice, showNotice, dismiss } = useBankNotice();

  const mountedRef = useRef(true);
  const startingPracticeRef = useRef(false);
  const searchSeqRef = useRef(0);
  const banksSeqRef = useRef(0);
  const workspaceSeqRef = useRef(0);
  const consumedInitialBankRef = useRef<string | null>(null);
  const loadedDayRef = useRef<string>(getShanghaiDateKey());
  const studyDay = useStudyDay(screen.kind !== "practice" && screen.kind !== "exam");

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    onSubViewActiveChange?.(screen.kind !== "overview");
  }, [screen.kind, onSubViewActiveChange]);

  useEffect(() => {
    return () => {
      onSubViewActiveChange?.(false);
    };
  }, [onSubViewActiveChange]);

  const loadBanks = useCallback(async () => {
    const seq = ++banksSeqRef.current;
    const requestedDay = getShanghaiDateKey();
    setLoadingBanks(true);
    setBanksError(null);
    const res = await listQuestionBanks();
    if (!mountedRef.current || seq !== banksSeqRef.current) return;
    setLoadingBanks(false);
    if (requestedDay !== getShanghaiDateKey()) return;
    if (!res.ok) {
      setBanksError(res.message || "读取题库列表失败");
      return;
    }
    const list = res.data ?? [];
    setBanks(list);
    writeMemorySnapshot(QB_BANKS_CACHE_KEY, list, refreshKey);
  }, [refreshKey]);

  const loadWorkspace = useCallback(async (bankId: string) => {
    const seq = ++workspaceSeqRef.current;
    const requestedDay = getShanghaiDateKey();
    setLoadingWorkspace(true);
    setWorkspaceError(null);
    const res = await getQuestionBankDetail(bankId);
    if (!mountedRef.current || seq !== workspaceSeqRef.current) return;
    setLoadingWorkspace(false);
    if (requestedDay !== getShanghaiDateKey()) return;
    if (!res.ok || !res.data) {
      setWorkspaceError(res.message || "读取题库详情失败");
      return;
    }
    setWorkspaceDetail(res.data);
  }, []);

  useEffect(() => {
    void loadBanks();
  }, [loadBanks]);

  // 练习页自行处理过期提醒，返回后再刷新工作台。
  useEffect(() => {
    if (studyDay === loadedDayRef.current || screen.kind === "practice" || screen.kind === "exam") return;
    if (studyDay !== getShanghaiDateKey()) return;
    loadedDayRef.current = studyDay;
    invalidateQuestionBankSnapshots();
    void loadBanks();
    if (screen.kind === "workspace") {
      void loadWorkspace(screen.bankId);
      if (workspaceDetail?.activeSessions.some(s => s.mode === "ebbinghaus" &&
        (s.answeredCount < s.totalCount || (s.pendingRetryCount ?? 0) > 0))) {
        showNotice("昨日练习已自动归档，已切换到今日计划", "info");
      }
    }
  }, [studyDay, screen, workspaceDetail, loadBanks, loadWorkspace, showNotice]);

  const loadOfficialCatalog = useCallback(
    async (forceRefresh = false) => {
      const seq = ++officialCatalogSeqRef.current;
      setLoadingOfficial(true);
      setOfficialError(null);
      const res = await listOfficialBanks(forceRefresh);
      if (!mountedRef.current || seq !== officialCatalogSeqRef.current) return;
      setLoadingOfficial(false);
      if (!res.ok || !res.data) {
        const msg = res.message || "获取官方题库列表失败";
        setOfficialError(msg);
        if (readMemorySnapshot(QB_OFFICIAL_CATALOG_CACHE_KEY)) {
          showNotice(msg, "error");
        }
        return;
      }
      setOfficialCatalog(res.data);
      writeMemorySnapshot(QB_OFFICIAL_CATALOG_CACHE_KEY, res.data);
      if (forceRefresh) {
        showNotice(res.message || "已刷新官方题库列表", "info");
      }
    },
    [showNotice]
  );

  useEffect(() => {
    if (overviewTab !== "cloud" || screen.kind !== "overview") return;
    // 进入分段时由本地服务检查 15 分钟缓存，避免内存快照永久遮住新版目录。
    void loadOfficialCatalog(false);
  }, [overviewTab, screen.kind, loadOfficialCatalog]);

  useEffect(() => {
    const items = officialCatalog?.items ?? [];
    if (items.length === 0) return;
    let active = true;
    void Promise.all(
      items.map(async (item) => [
        item.itemId,
        await computeLegacyOfficialBankPrefix(
          SCHOOL_MANIFEST.schoolId,
          item.itemId
        ),
      ] as const)
    ).then((entries) => {
      if (!active) return;
      setLegacyOfficialPrefixes(Object.fromEntries(entries));
    });
    return () => {
      active = false;
    };
  }, [officialCatalog]);

  const updatableByBankId = useMemo(() => {
    const map = new Map<string, PendingOfficialUpdate>();
    const items = officialCatalog?.items ?? [];
    for (const item of items) {
      const matches = matchLocalOfficialBanks(item, banks, legacyOfficialPrefixes[item.itemId]);
      for (const localBank of matches) {
        const state = resolveOfficialBankInstallState(item, localBank);
        if (state.kind === "content_update" || state.kind === "meta_update") {
          map.set(localBank.id, { item, localBank, mode: state.kind === "meta_update" ? "meta" : "content" });
        }
      }
    }
    return map;
  }, [officialCatalog, banks, legacyOfficialPrefixes]);

  const handleInstallOfficialBank = useCallback(
    async (item: PublicOfficialBankItem) => {
      if (officialBusyItemId) return;
      setOfficialBusyItemId(item.itemId);
      setOfficialBusyLabel(`正在下载并导入「${item.title}」…`);
      try {
        const download = await prepareOfficialBank(item, null);
        const result = download.ok ? await applyOfficialBank(download.prepared) : download;
        if (!mountedRef.current) return;
        if (result.ok) {
          invalidateQuestionBankSnapshots();
          await loadBanks();
          showNotice(result.message, "info");
        } else {
          showNotice(result.message, "error");
        }
      } finally {
        if (mountedRef.current) {
          setOfficialBusyItemId(null);
          setOfficialBusyLabel(null);
        }
      }
    },
    [officialBusyItemId, loadBanks, showNotice]
  );

  const handleRequestOfficialUpdate = useCallback(
    (
      item: PublicOfficialBankItem,
      localBank: QuestionBankSummary,
      mode: "content" | "meta"
    ) => {
      if (officialBusyItemId) return;
      setRemoveObsoleteOfficial(false);
      setPendingOfficialUpdate({ item, localBank, mode });
    },
    [officialBusyItemId]
  );

  const handleConfirmOfficialUpdate = useCallback(async () => {
    if (!pendingOfficialUpdate || officialBusyItemId) return;
    const { item, localBank, mode, prepared } = pendingOfficialUpdate;
    setOfficialBusyItemId(item.itemId);
    setOfficialBusyLabel(
      mode === "meta"
        ? `正在同步「${localBank.name}」元信息…`
        : prepared ? `正在更新「${localBank.name}」…` : `正在下载并核对「${localBank.name}」…`
    );
    try {
      if (mode === "content" && !prepared) {
        const download = await prepareOfficialBank(item, localBank);
        if (!mountedRef.current) return;
        if (download.ok) {
          setPendingOfficialUpdate({ item, localBank, mode, prepared: download.prepared });
        } else {
          setPendingOfficialUpdate(null);
          showNotice(download.message, "error");
        }
        return;
      }
      const result = prepared
        ? await applyOfficialBank(prepared, removeObsoleteOfficial)
        : await syncOfficialBankMetadataOnly(item, localBank);
      if (!mountedRef.current) return;
      setPendingOfficialUpdate(null);
      if (result.ok) {
        invalidateQuestionBankSnapshots();
        await loadBanks();
        if (screen.kind === "workspace" && screen.bankId === localBank.id) {
          await loadWorkspace(localBank.id);
        }
        showNotice(result.message, "info");
      } else {
        showNotice(result.message, "error");
      }
    } finally {
      if (mountedRef.current) {
        setOfficialBusyItemId(null);
        setOfficialBusyLabel(null);
      }
    }
  }, [
    pendingOfficialUpdate,
    officialBusyItemId,
    removeObsoleteOfficial,
    loadBanks,
    loadWorkspace,
    screen,
    showNotice,
  ]);

  // 首页指标卡直达主推题库工作台
  useEffect(() => {
    if (!initialBankId || consumedInitialBankRef.current === initialBankId) {
      return;
    }
    consumedInitialBankRef.current = initialBankId;
    setWorkspaceDetail(null);
    setScreen({ kind: "workspace", bankId: initialBankId });
    void loadWorkspace(initialBankId);
  }, [initialBankId, loadWorkspace]);

  const searchBankOptions = useMemo<SelectFieldOption[]>(
    () => [
      { value: "", label: "全部题库" },
      ...banks.map((b) => ({
        value: b.id,
        label: b.name,
      })),
    ],
    [banks]
  );

  const searchTypeOptions = useMemo<SelectFieldOption[]>(
    () => [
      { value: "", label: "全部交互类型" },
      ...QUESTION_TYPE_ORDER.map((qt) => ({
        value: qt,
        label: QUESTION_TYPE_INTERACTION_LABELS[qt],
      })),
    ],
    []
  );

  // 执行防抖全库搜题（支持题库/题型/错题/收藏筛选与分页）
  const runSearch = useCallback(
    async (
      query: string,
      bankId: string,
      qtype: string,
      onlyWrong: boolean,
      onlyFavorite: boolean,
      offset = 0,
      append = false
    ) => {
      if (
        !query.trim() &&
        !bankId &&
        !qtype &&
        !onlyWrong &&
        !onlyFavorite
      ) {
        setSearchResults([]);
        setSearchTotalMatched(0);
        setHasSearched(false);
        return;
      }
      const seq = ++searchSeqRef.current;
      if (append) {
        setLoadingMoreSearch(true);
      } else {
        setSearching(true);
      }
      try {
        const res = await searchQuestions({
          query: query.trim(),
          bankId: bankId || undefined,
          questionType: (qtype as QuestionType) || undefined,
          onlyWrong: onlyWrong || undefined,
          onlyFavorite: onlyFavorite || undefined,
          limit: SEARCH_PAGE_SIZE,
          offset,
        });
        if (!mountedRef.current || seq !== searchSeqRef.current) return;
        setHasSearched(true);
        if (res.ok && res.data) {
          setSearchTotalMatched(res.data.totalMatched);
          setSearchResults((prev) =>
            append ? [...prev, ...res.data!.items] : res.data!.items
          );
        } else if (!append) {
          setSearchResults([]);
          setSearchTotalMatched(0);
        }
      } finally {
        if (mountedRef.current && seq === searchSeqRef.current) {
          setSearching(false);
          setLoadingMoreSearch(false);
        }
      }
    },
    []
  );

  useEffect(() => {
    if (overviewTab !== "search") return;
    const timer = window.setTimeout(() => {
      void runSearch(
        searchQuery,
        searchBankId,
        searchType,
        searchWrongOnly,
        searchFavOnly,
        0,
        false
      );
    }, 220);
    return () => window.clearTimeout(timer);
  }, [
    overviewTab,
    searchQuery,
    searchBankId,
    searchType,
    searchWrongOnly,
    searchFavOnly,
    runSearch,
  ]);

  const handleOpenWorkspace = useCallback(
    (bankId: string) => {
      setWorkspaceDetail(null);
      setScreen({ kind: "workspace", bankId });
      void loadWorkspace(bankId);
    },
    [loadWorkspace]
  );

  const handleStartPractice = useCallback(
    async (
      bankId: string,
      mode: PracticeMode,
      filter?: PracticeFilter,
      forceNew = false,
      resumeSessionId?: string,
      returnTo: "workspace" | "overview" = "workspace"
    ) => {
      if (startingPracticeRef.current) return;
      // 跨日时先刷新两个入口，避免按昨天的题量续做或加练。
      const today = getShanghaiDateKey();
      if (mode === "ebbinghaus" && today !== loadedDayRef.current) {
        loadedDayRef.current = today;
        invalidateQuestionBankSnapshots();
        void loadWorkspace(bankId);
        void loadBanks();
        showNotice("昨日学习时间已到，已自动归档并刷新今日计划", "info");
        return;
      }
      startingPracticeRef.current = true;
      try {
        const res = await startOrResumePractice({
          bankId,
          mode,
          filter,
          forceNew,
          resumeSessionId,
        });
        if (!mountedRef.current) return;
        if (res.ok && res.data) {
          if (res.data.resumed) {
            showNotice(res.message, "info");
          }
          setScreen({ kind: "practice", bankId, returnTo, session: res.data });
        } else {
          const archivedByDay = Boolean(res.message?.includes("已自动归档"));
          const staleResume = Boolean(
            resumeSessionId || archivedByDay || res.message?.includes("已结束")
          );
          if (staleResume) {
            loadedDayRef.current = getShanghaiDateKey();
            invalidateQuestionBankSnapshots();
            void loadWorkspace(bankId);
            void loadBanks();
          }
          showNotice(
            res.message || "无法开始练习",
            archivedByDay ? "info" : "error"
          );
        }
      } finally {
        startingPracticeRef.current = false;
      }
    },
    [loadBanks, loadWorkspace, showNotice]
  );

  const handleAbandonSession = useCallback(
    async (bankId: string, sessionId: string) => {
      const res = await abandonPracticeSession(sessionId);
      if (!mountedRef.current) return;
      if (res.ok) {
        discardScratchpads(bankId, `practice:${sessionId}`);
        showNotice("已清除该断点进度", "info");
        void loadWorkspace(bankId);
      } else {
        showNotice(res.message || "放弃断点失败", "error");
      }
    },
    [loadWorkspace, showNotice]
  );

  const handleStartExam = useCallback(async (config: ExamConfigInput) => {
    const res = await startMockExam(config);
    if (!mountedRef.current) return;
    if (res.ok && res.data) {
      invalidateQuestionBankSnapshots();
      setScreen({ kind: "exam", bankId: config.bankId, exam: res.data });
    } else {
      throw new Error(res.message || "生成模拟试卷失败");
    }
  }, []);

  const handleOpenExamHistoryItem = useCallback(
    async (bankId: string, examId: string) => {
      const res = await getMockExamDetail(examId);
      if (!mountedRef.current) return;
      if (res.ok && res.data) {
        setScreen({ kind: "exam", bankId, exam: res.data });
      } else {
        showNotice(res.message || "读取模拟考记录失败", "error");
      }
    },
    [showNotice]
  );

  const handleAbandonExam = useCallback(
    async (bankId: string, examId: string) => {
      const res = await abandonMockExam(examId);
      if (!mountedRef.current) return;
      if (res.ok) {
        discardScratchpads(bankId, `exam:${examId}`);
        invalidateQuestionBankSnapshots();
        showNotice(res.message || "已放弃未完成的模拟考试", "info");
        void loadWorkspace(bankId);
        void loadBanks();
      } else {
        showNotice(res.message || "放弃模拟考试失败", "error");
      }
    },
    [loadBanks, loadWorkspace, showNotice]
  );

  const handleDataMutated = useCallback(() => {
    invalidateQuestionBankSnapshots();
  }, []);

  const openImportModal = (
    tab: ImportModalTab = "import",
    defaultBankId: string | null = null
  ) => {
    setImportInitialTab(tab);
    setImportDefaultBankId(defaultBankId);
    setImportOpen(true);
  };

  const totalQuestions = banks.reduce((sum, b) => sum + b.totalQuestions, 0);
  const totalDue = banks.reduce((sum, b) => sum + b.dueCount, 0);
  const totalTodayNew = banks.reduce(
    (sum, b) => sum + (b.todayNewRemaining ?? 0),
    0
  );
  const todayTasks = formatDailyTaskCounts(totalTodayNew, totalDue);

  return (
    <BankNoticeContext.Provider value={showNotice}>
      <FloatingNotice
        message={notice?.message ?? null}
        tone={notice?.tone ?? "info"}
        portalTarget={notice?.portalTarget}
        onClose={dismiss}
      />

      {screen.kind === "practice" ? (
        <PracticeSessionView
          key={screen.session.id}
          session={screen.session}
          onExit={() => {
            const bid = screen.bankId;
            loadedDayRef.current = getShanghaiDateKey();
            if (screen.returnTo === "overview") {
              setScreen({ kind: "overview" });
              void loadBanks();
            } else {
              setScreen({ kind: screen.returnTo, bankId: bid });
              void loadWorkspace(bid);
              void loadBanks();
            }
          }}
          onNotice={showNotice}
          onDataMutated={handleDataMutated}
          onRetryWrong={(questionIds) =>
            void handleStartPractice(
              screen.bankId,
              "wrong",
              { customQuestionIds: questionIds },
              true,
              undefined,
              screen.returnTo
            )
          }
          onContinueExtraStudy={(extraCount) =>
            void handleStartPractice(
              screen.bankId,
              "ebbinghaus",
              { dailyKind: "study", extraNewCount: extraCount },
              true,
              undefined,
              screen.returnTo
            )
          }
        />
      ) : screen.kind === "analysis" ? (
        <BankLearningAnalysisView
          bankId={screen.bankId}
          studyDay={studyDay}
          banks={banks}
          detail={workspaceDetail}
          loadError={workspaceError}
          onLoad={loadWorkspace}
          onSelect={(bankId) => setScreen({ kind: "analysis", bankId })}
          onBack={() => setScreen({ kind: "overview" })}
          onChanged={(message, deleted) => {
            invalidateQuestionBankSnapshots();
            showNotice(message);
            void loadBanks();
            if (deleted) {
              setWorkspaceDetail(null);
              setScreen({ kind: "analysis", bankId: "" });
            }
          }}
        />
      ) : screen.kind === "exam" ? (
        <ExamSessionView
          key={screen.exam.summary.id}
          initialExam={screen.exam}
          onExit={() => {
            const bid = screen.bankId;
            setScreen({ kind: "workspace", bankId: bid });
            void loadWorkspace(bid);
            void loadBanks();
          }}
          onRetryWrong={(questionIds) => {
            void handleStartPractice(
              screen.bankId,
              "wrong",
              questionIds.length > 0
                ? { customQuestionIds: questionIds }
                : undefined,
              true
            );
          }}
          onNotice={showNotice}
          onDataMutated={handleDataMutated}
        />
      ) : screen.kind === "workspace" ? (
        <BankWorkspaceView
          detail={workspaceDetail}
          loading={loadingWorkspace}
          loadError={workspaceError}
          officialUpdate={
            updatableByBankId.get(screen.bankId)
              ? {
                  version: updatableByBankId.get(screen.bankId)!.item.version,
                  questionCount:
                    updatableByBankId.get(screen.bankId)!.item.questionCount,
                  busy:
                    officialBusyItemId ===
                    updatableByBankId.get(screen.bankId)!.item.itemId,
                }
              : null
          }
          onRequestOfficialUpdate={() => {
            const target = updatableByBankId.get(screen.bankId);
            if (target) {
              handleRequestOfficialUpdate(
                target.item,
                target.localBank,
                target.mode
              );
            }
          }}
          onReload={() => void loadWorkspace(screen.bankId)}
          onBack={() => {
            setScreen({ kind: "overview" });
            void loadBanks();
          }}
          onOpenImportAppend={() => openImportModal("import", screen.bankId)}
          onStartPractice={(mode, filter, forceNew, resumeSessionId) =>
            void handleStartPractice(
              screen.bankId,
              mode,
              filter,
              forceNew,
              resumeSessionId
            )
          }
          onAbandonSession={(sid) =>
            void handleAbandonSession(screen.bankId, sid)
          }
          onAbandonExam={(examId) =>
            void handleAbandonExam(screen.bankId, examId)
          }
          onStartExam={handleStartExam}
          onOpenExamHistoryItem={(examId) =>
            void handleOpenExamHistoryItem(screen.bankId, examId)
          }
          onBankUpdated={(msg) => {
            invalidateQuestionBankSnapshots();
            showNotice(msg, "info");
            void loadWorkspace(screen.bankId);
            void loadBanks();
          }}
          onBankDeleted={(msg) => {
            invalidateQuestionBankSnapshots();
            showNotice(msg, "info");
            setScreen({ kind: "overview" });
            void loadBanks();
          }}
        />
      ) : (
        <div className="qb-page" data-testid="question-bank-page">
          <header className="subpage-topbar">
            {showBackButton ? (
              <button
                type="button"
                className="subpage-topbar__back"
                onClick={onBack}
                data-testid="qb-back-btn"
              >
                <ChevronLeft size={18} strokeWidth={2} aria-hidden="true" />
                <span>{backLabel}</span>
              </button>
            ) : (
              <span className="subpage-topbar__spacer" aria-hidden="true" />
            )}

            <h1 className="subpage-topbar__title">题库</h1>

            <div className="subpage-topbar__right">
              <button
                type="button"
                className="subpage-topbar__action"
                onClick={() => openImportModal("import", null)}
                data-testid="qb-open-import-btn"
              >
                <Plus size={15} strokeWidth={2} aria-hidden="true" />
                <span>导入</span>
              </button>
            </div>
          </header>

          <div className="qb-subhead">
            <p className="subpage-subtitle tabular">
              {banks.length === 0
                ? "本地离线刷题 · 每日学习计划"
                : `${banks.length} 个题库 · 共 ${totalQuestions} 题${
                    todayTasks ? ` · ${todayTasks}` : ""
                  }`}
            </p>
            <div className="qb-overview-tools">
              <div
                className="qb-segmented"
                role="tablist"
                aria-label="题库视图切换"
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={overviewTab === "banks"}
                  className={`qb-segmented__btn${overviewTab === "banks" ? " is-active" : ""}`}
                  onClick={() => setOverviewTab("banks")}
                  data-testid="qb-tab-banks"
                >
                  我的题库
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={overviewTab === "cloud"}
                  className={`qb-segmented__btn${overviewTab === "cloud" ? " is-active" : ""}`}
                  onClick={() => setOverviewTab("cloud")}
                  data-testid="qb-tab-cloud"
                >
                  官方题库
                  {updatableByBankId.size > 0 && (
                    <span
                      className="qb-segmented__dot"
                      aria-label={`有 ${updatableByBankId.size} 套题库可更新`}
                    />
                  )}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={overviewTab === "search"}
                  className={`qb-segmented__btn${overviewTab === "search" ? " is-active" : ""}`}
                  onClick={() => setOverviewTab("search")}
                  data-testid="qb-tab-search"
                >
                  全库搜题
                </button>
              </div>
              <button
                type="button"
                className="qb-field-switch"
                data-testid="qb-root-analysis"
                onClick={() => setScreen({ kind: "analysis", bankId: "" })}
              >
                <ChartNoAxesCombined size={16} aria-hidden="true" />
                学习与个性化
                <ChevronRight size={14} aria-hidden="true" />
              </button>
            </div>
          </div>

          {overviewTab === "banks" ? (
            <div key="banks" className="qb-pane">
              {loadingBanks && banks.length === 0 ? (
                <EmptyStateCard
                  busy
                  icon={<BookOpen size={17} strokeWidth={1.8} />}
                  title="正在读取本地题库"
                  description="正在加载本地题库与复习进度"
                />
              ) : banksError && banks.length === 0 ? (
                <EmptyStateCard
                  tone="error"
                  role="alert"
                  icon={<AlertCircle size={17} strokeWidth={1.9} />}
                  title="题库列表读取失败"
                  description={banksError}
                  actions={[
                    {
                      label: "重试",
                      onClick: () => void loadBanks(),
                      showChevron: false,
                    },
                  ]}
                />
              ) : banks.length === 0 ? (
                <EmptyStateCard
                  icon={<BookOpen size={17} strokeWidth={1.8} />}
                  testId="qb-empty-state"
                  title="还没有本地题库"
                  description="可直接从本校官方题库免登录一键导入，或用 AI 提示词整理个人复习资料"
                  actions={[
                    {
                      label: "浏览官方题库",
                      variant: "primary",
                      onClick: () => setOverviewTab("cloud"),
                      testId: "qb-empty-cloud-btn",
                    },
                    {
                      label: "本地 / AI 导入",
                      variant: "ghost",
                      onClick: () => openImportModal("import", null),
                      testId: "qb-empty-import-btn",
                    },
                  ]}
                />
              ) : (
                <div className="qb-list-surface" data-testid="qb-bank-list">
                  {banks.map((bank) => (
                    <button
                      key={bank.id}
                      type="button"
                      className="qb-bank-row"
                      onClick={() => handleOpenWorkspace(bank.id)}
                      data-testid={`qb-bank-row-${bank.id}`}
                    >
                      <div className="qb-bank-row__main">
                        <div className="qb-bank-row__title-line">
                          <span className="qb-bank-row__title">
                            {bank.name}
                          </span>
                          {updatableByBankId.has(bank.id) && (
                            <span className="qb-pill qb-pill--notice">
                              有更新
                            </span>
                          )}
                          {bank.daysUntilExam !== null &&
                            bank.daysUntilExam >= 0 && (
                              <span className="qb-pill tabular">
                                {bank.daysUntilExam === 0
                                  ? "今日考试"
                                  : `${bank.daysUntilExam} 天后考`}
                              </span>
                            )}
                        </div>
                        <div className="qb-bank-row__meta tabular">
                          <span>
                            已刷 {bank.answeredCount}/{bank.totalQuestions} 题
                          </span>
                          {bank.wrongCount > 0 && (
                            <span>· 错题 {bank.wrongCount}</span>
                          )}
                          {bank.favoriteCount > 0 && (
                            <span>· 收藏 {bank.favoriteCount}</span>
                          )}
                        </div>
                      </div>

                      <div className="qb-bank-row__right">
                        {bank.dueCount + (bank.todayNewRemaining ?? 0) > 0 && (
                          <span className="qb-pill qb-pill--notice tabular">
                            {formatDailyTaskCounts(bank.todayNewRemaining, bank.dueCount)}
                          </span>
                        )}
                        <ChevronRight
                          size={16}
                          strokeWidth={1.8}
                          aria-hidden="true"
                        />
                      </div>
                    </button>
                  ))}
                </div>
              )}
            </div>
          ) : overviewTab === "cloud" ? (
            <OfficialBankTab
              banks={banks}
              checkingBanks={loadingBanks}
              banksError={banksError}
              catalog={officialCatalog}
              loading={loadingOfficial}
              error={officialError}
              busyItemId={officialBusyItemId}
              busyLabel={officialBusyLabel}
              legacyPrefixes={legacyOfficialPrefixes}
              onRefresh={() => {
                if (banksError) void loadBanks();
                void loadOfficialCatalog(true);
              }}
              onInstall={(item) => void handleInstallOfficialBank(item)}
              onRequestUpdate={handleRequestOfficialUpdate}
              onOpenBank={handleOpenWorkspace}
            />
          ) : (
            <div key="search" className="qb-pane" data-testid="qb-search-pane">
              <div className="qb-search-bar">
                <Search
                  size={16}
                  strokeWidth={1.9}
                  className="qb-search-bar__icon"
                  aria-hidden="true"
                />
                <input
                  type="search"
                  className="qb-search-bar__input"
                  placeholder="搜索题干、选项、解析或个人笔记关键词"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  data-testid="qb-search-input"
                />
                {searchQuery && (
                  <button
                    type="button"
                    className="qb-search-bar__clear"
                    onClick={() => setSearchQuery("")}
                    aria-label="清空搜索词"
                  >
                    <X size={14} strokeWidth={2} aria-hidden="true" />
                  </button>
                )}
              </div>

              <div className="qb-browser-filters">
                {banks.length > 1 && (
                  <div className="qb-browser-filters__select">
                    <SelectField
                      value={searchBankId}
                      options={searchBankOptions}
                      size="sm"
                      onChange={setSearchBankId}
                      ariaLabel="按题库筛选"
                      testId="qb-search-bank-filter"
                    />
                  </div>
                )}
                <div className="qb-browser-filters__select">
                  <SelectField
                    value={searchType}
                    options={searchTypeOptions}
                    size="sm"
                    onChange={setSearchType}
                    ariaLabel="按题型筛选"
                    testId="qb-search-type-filter"
                  />
                </div>
                <QuestionFilterButtons wrong={searchWrongOnly} favorite={searchFavOnly}
                  onWrong={setSearchWrongOnly} onFavorite={setSearchFavOnly} />
              </div>

              {searching ? (
                <EmptyStateCard
                  busy
                  icon={<Search size={17} strokeWidth={1.8} />}
                  title="正在全库检索"
                  description="基于本地 SQLite 索引快速匹配中"
                />
              ) : !hasSearched ? (
                <EmptyStateCard
                  icon={<Search size={17} strokeWidth={1.8} />}
                  title="全库离线搜题"
                  description="输入关键词（支持中英文、公式与笔记）或按题库、题型、错题、收藏筛选"
                />
              ) : searchResults.length === 0 ? (
                <EmptyStateCard
                  icon={<Search size={17} strokeWidth={1.8} />}
                  title="未找到匹配题目"
                  description="请尝试缩短关键词或放宽筛选条件"
                />
              ) : (
                <>
                  <div className="qb-section-head">
                    <span
                      className="qb-section-title tabular"
                      data-testid="qb-search-total-count"
                    >
                      共命中 {searchTotalMatched} 题
                    </span>
                    <button
                      type="button"
                      className="qb-light-btn"
                      data-testid="qb-search-practice-btn"
                      onClick={() => {
                        const first = searchResults[0];
                        if (!first) return;
                        void handleStartPractice(
                          first.bankId,
                          "topic",
                          {
                            customQuestionIds: searchResults.map((x) => x.id),
                          },
                          true,
                          undefined,
                          "overview"
                        );
                      }}
                    >
                      <Play size={13} strokeWidth={2} aria-hidden="true" />
                      <span>用这些题开练 ({searchResults.length})</span>
                    </button>
                  </div>

                  <div
                    className="qb-list-surface"
                    data-testid="qb-search-results"
                  >
                    {searchResults.map((item) => (
                      <button
                        key={item.id}
                        type="button"
                        className="qb-search-row"
                        onClick={() => {
                          setInspectedQuestion(item);
                          setInspectNoteDraft(item.userNote ?? "");
                        }}
                      >
                        <div className="qb-search-row__meta">
                          <span className="qb-pill qb-pill--type">
                            {getQuestionTypeDisplayLabel(item)}
                          </span>
                          {(item.bankName || item.chapter) && (() => {
                            const pathText = [item.bankName, item.chapter]
                              .filter(Boolean)
                              .join(" · ");
                            return (
                              <span
                                className="qb-search-row__path"
                                title={pathText}
                              >
                                {pathText}
                              </span>
                            );
                          })()}
                          {item.state.isWrong && (
                            <span className="qb-pill">
                              {item.state.wrongReason === "unknown" ? "不会" : "错题"}
                            </span>
                          )}
                        </div>
                        <div className="qb-search-row__stem">{item.stem}</div>
                      </button>
                    ))}
                  </div>

                  {searchResults.length < searchTotalMatched && (
                    <div className="qb-load-more-wrap">
                      <button
                        type="button"
                        className="qb-light-btn tabular"
                        disabled={loadingMoreSearch}
                        onClick={() =>
                          void runSearch(
                            searchQuery,
                            searchBankId,
                            searchType,
                            searchWrongOnly,
                            searchFavOnly,
                            searchResults.length,
                            true
                          )
                        }
                      >
                        {loadingMoreSearch
                          ? "加载中..."
                          : `加载更多（已显示 ${searchResults.length}/${searchTotalMatched}）`}
                      </button>
                    </div>
                  )}
                </>
              )}
            </div>
          )}
        </div>
      )}

      {/* 导入与建题弹窗 */}
      <ImportBankModal
        open={importOpen}
        initialTab={importInitialTab}
        banks={banks}
        defaultBankId={importDefaultBankId}
        onClose={() => setImportOpen(false)}
        onImported={({ bankId, message, stayOpen }) => {
          invalidateQuestionBankSnapshots();
          void loadBanks();
          if (stayOpen) {
            if (screen.kind === "workspace" && screen.bankId === bankId) {
              void loadWorkspace(bankId);
            }
            return;
          }
          showNotice(message, "info");
          if (screen.kind === "workspace" && screen.bankId === bankId) {
            void loadWorkspace(bankId);
          } else {
            handleOpenWorkspace(bankId);
          }
        }}
      />

      {/* 搜题单题详情弹窗 */}
      <ModalSheet
        open={Boolean(inspectedQuestion)}
        onClose={() => setInspectedQuestion(null)}
        labelledBy="qb-inspect-title"
        variant={viewport === "mobile" ? "sheet" : "dialog"}
      >
        {inspectedQuestion && (
          <>
            <div className="shared-modal__head">
              <div className="shared-modal__head-text">
                <h2 id="qb-inspect-title" className="shared-modal__title">
                  {getQuestionTypeDisplayLabel(inspectedQuestion)}
                  {inspectedQuestion.bankName
                    ? ` · ${inspectedQuestion.bankName}`
                    : ""}
                </h2>
                <p className="shared-modal__subtitle">
                  {[inspectedQuestion.chapter, inspectedQuestion.section]
                    .filter(Boolean)
                    .join(" / ") || "未分章"}
                </p>
              </div>
              <button
                type="button"
                className="shared-modal__close"
                onClick={() => setInspectedQuestion(null)}
                aria-label="关闭题目详情"
              >
                <X size={18} strokeWidth={1.9} aria-hidden="true" />
              </button>
            </div>

            <div className="shared-modal__scroll">
              <div className="qb-modal-stack">
                <p className="qb-question-stem">{inspectedQuestion.stem}</p>

                {inspectedQuestion.options.length > 0 && (
                  <div className="qb-options-list">
                    {inspectedQuestion.options.map((opt) => (
                      <div key={opt.key} className="qb-option-btn">
                        <span className="qb-option-key">{opt.key}</span>
                        <span className="qb-option-text">{opt.text}</span>
                      </div>
                    ))}
                  </div>
                )}

                <div className="qb-answer-box">
                  <div className="qb-answer-box__block">
                    <span className="qb-answer-box__label">参考答案</span>
                    <div className="qb-answer-box__body">
                      {formatQuestionAnswerText(inspectedQuestion.answer)}
                    </div>
                  </div>
                  {inspectedQuestion.explanation && (
                    <div className="qb-answer-box__block">
                      <span className="qb-answer-box__label">解析</span>
                      <div className="qb-answer-box__body">
                        {inspectedQuestion.explanation}
                      </div>
                    </div>
                  )}
                </div>

                <div className="qb-field">
                  <label className="qb-field__label">个人笔记</label>
                  <textarea
                    className="qb-textarea qb-textarea--compact"
                    value={inspectNoteDraft}
                    onChange={(e) => setInspectNoteDraft(e.target.value)}
                    placeholder="添加个人易错批注"
                  />
                </div>
              </div>
            </div>

            <div className="qb-inspect-footer">
              <button
                type="button"
                className="qb-light-btn"
                onClick={() => {
                  void toggleQuestionFavorite(inspectedQuestion.id).then(
                    (res) => {
                      if (res.ok && res.data) {
                        setInspectedQuestion((cur) =>
                          cur ? { ...cur, state: res.data! } : null
                        );
                        setSearchResults((prev) =>
                          prev.map((x) =>
                            x.id === inspectedQuestion.id
                              ? { ...x, state: res.data! }
                              : x
                          )
                        );
                        invalidateQuestionBankSnapshots();
                        showNotice(res.message || "已更新收藏", "info");
                      }
                    }
                  );
                }}
              >
                <Star
                  size={14}
                  strokeWidth={1.9}
                  fill={
                    inspectedQuestion.state.isFavorite ? "currentColor" : "none"
                  }
                  aria-hidden="true"
                />
                <span>
                  {inspectedQuestion.state.isFavorite ? "已收藏" : "收藏"}
                </span>
              </button>

              <div className="qb-inline-actions">
                <button
                  type="button"
                  className="qb-light-btn"
                  onClick={() => {
                    setEditingSearchQuestion(inspectedQuestion);
                    setInspectedQuestion(null);
                  }}
                >
                  <Pencil size={13} strokeWidth={1.9} aria-hidden="true" />
                  <span>编辑</span>
                </button>
                <button
                  type="button"
                  className="qb-light-btn"
                  disabled={savingInspectNote}
                  onClick={() => {
                    setSavingInspectNote(true);
                    void updateQuestionNote(
                      inspectedQuestion.id,
                      inspectNoteDraft
                    ).then((res) => {
                      setSavingInspectNote(false);
                      if (res.ok) {
                        const saved = res.data ?? null;
                        setInspectedQuestion((cur) =>
                          cur ? { ...cur, userNote: saved } : null
                        );
                        setSearchResults((prev) =>
                          prev.map((x) =>
                            x.id === inspectedQuestion.id
                              ? { ...x, userNote: saved }
                              : x
                          )
                        );
                        showNotice("已保存个人笔记", "info");
                      }
                    });
                  }}
                >
                  <span>{savingInspectNote ? "保存中..." : "保存笔记"}</span>
                </button>
                <button
                  type="button"
                  className="qb-light-btn"
                  onClick={() => {
                    const bid = inspectedQuestion.bankId;
                    setInspectedQuestion(null);
                    handleOpenWorkspace(bid);
                  }}
                >
                  <span>进入题库</span>
                </button>
              </div>
            </div>
          </>
        )}
      </ModalSheet>

      {/* 云题库更新确认弹窗（先确认再下载，取消不消耗下载流量） */}
      <ModalSheet
        open={Boolean(pendingOfficialUpdate)}
        onClose={() => {
          if (!officialBusyItemId) setPendingOfficialUpdate(null);
        }}
        disableDismiss={Boolean(officialBusyItemId)}
        labelledBy="qb-official-update-title"
        panelTestId="qb-official-update-modal"
        variant={viewport === "mobile" ? "sheet" : "dialog"}
      >
        {pendingOfficialUpdate && (
          <>
            <div className="shared-modal__head">
              <div className="shared-modal__head-text">
                <h2 id="qb-official-update-title" className="shared-modal__title">
                  {officialPreview ? "确认题库变化" : "更新官方题库？"}
                </h2>
                <p className="shared-modal__subtitle tabular">
                  本地题库「{pendingOfficialUpdate.localBank.name}」
                  {pendingOfficialUpdate.localBank.officialVersion
                    ? ` · v${pendingOfficialUpdate.localBank.officialVersion} → v${pendingOfficialUpdate.item.version}`
                    : ` → v${pendingOfficialUpdate.item.version}`}
                  {pendingOfficialUpdate.item.questionCount != null
                    ? ` · 共 ${pendingOfficialUpdate.item.questionCount} 题`
                    : ""}
                  {pendingOfficialUpdate.mode === "content" &&
                  formatOfficialBytes(pendingOfficialUpdate.item.byteLength)
                    ? ` · 约 ${formatOfficialBytes(pendingOfficialUpdate.item.byteLength)}`
                    : ""}
                </p>
              </div>
              <button
                type="button"
                className="shared-modal__close"
                disabled={Boolean(officialBusyItemId)}
                onClick={() => setPendingOfficialUpdate(null)}
                aria-label="关闭更新确认弹窗"
              >
                <X size={18} strokeWidth={1.9} aria-hidden="true" />
              </button>
            </div>

            <div className="shared-modal__scroll">
              <div className="qb-update-modal-body">
                {pendingOfficialUpdate.mode === "meta" ? (
                  <p className="qb-update-modal-note">
                    题目内容未变，确认后仅同步版本号与简介，无需下载题库文件。
                  </p>
                ) : !officialPreview ? (
                  <p className="qb-update-modal-note">
                    先下载新版并与这份本机题库比对。确认变化后才会写入，取消不会修改学习记录。
                  </p>
                ) : (
                  <>
                    <ul className="qb-update-modal-list tabular" data-testid="qb-official-change-preview">
                      <li>新增 {officialPreview.added} 题，修改 {officialPreview.modified} 题，仅调序 {officialPreview.moved} 题，内容与顺序未变 {officialPreview.unchanged} 题。</li>
                      {officialPreview.adoptedSourceIds > 0 && <li>{officialPreview.adoptedSourceIds} 道旧题已匹配新版编号，将沿用原进度。</li>}
                      {officialPreview.obsolete > 0 && (
                        <li>有 {officialPreview.obsolete} 道旧题未匹配，默认保留。其中 {officialPreview.protected} 道有个人记录或关联练习，无法批量移除。</li>
                      )}
                      {officialPreview.missingSourceIds > 0 && officialPreview.obsolete > 0 && (
                        <li>部分题目缺少固定编号，题干改写后可能被识别为新题。建议保留旧题。</li>
                      )}
                      <li>保留学习进度、收藏、笔记和自建题，备考计划不变。</li>
                    </ul>
                    {officialPreview.obsolete > officialPreview.protected && (
                      <label className="qb-update-checkbox">
                        <input
                          type="checkbox"
                          checked={removeObsoleteOfficial}
                          disabled={Boolean(officialBusyItemId)}
                          onChange={(e) => setRemoveObsoleteOfficial(e.target.checked)}
                          data-testid="qb-official-remove-obsolete-checkbox"
                        />
                        <span className="qb-update-checkbox__text">
                          <strong>移除 {officialPreview.obsolete - officialPreview.protected} 道无个人记录的旧题</strong>
                          <span>仅移除未匹配的官方题。含这些题且尚无进度的练习会结束。</span>
                        </span>
                      </label>
                    )}
                  </>
                )}
              </div>
            </div>

            <div className="qb-inspect-footer">
              <button
                type="button"
                className="btn-secondary"
                disabled={Boolean(officialBusyItemId)}
                onClick={() => setPendingOfficialUpdate(null)}
                data-testid="qb-official-update-cancel-btn"
              >
                取消
              </button>
              <button
                type="button"
                className="btn-primary"
                disabled={Boolean(officialBusyItemId)}
                onClick={() => void handleConfirmOfficialUpdate()}
                data-testid="qb-official-update-confirm-btn"
              >
                {pendingOfficialUpdate.mode === "content" && !officialPreview
                  ? officialBusyItemId ? "正在核对…" : "下载并预览"
                  : officialBusyItemId ? "正在更新…" : "确认更新"}
              </button>
            </div>
          </>
        )}
      </ModalSheet>

      <QuestionEditModal
        open={Boolean(editingSearchQuestion)}
        question={editingSearchQuestion}
        onClose={() => setEditingSearchQuestion(null)}
        onSaved={(updated) => {
          setSearchResults((prev) =>
            prev.map((x) => (x.id === updated.id ? updated : x))
          );
          invalidateQuestionBankSnapshots();
          showNotice("已保存题目修改", "info");
        }}
        onDeleted={(deletedId) => {
          setSearchResults((prev) => prev.filter((x) => x.id !== deletedId));
          setSearchTotalMatched((prev) => Math.max(0, prev - 1));
          invalidateQuestionBankSnapshots();
          void loadBanks();
          showNotice("已删除该题目", "info");
        }}
      />
    </BankNoticeContext.Provider>
  );
}
