import type { ApiResponse } from "../../platform/contracts";
import { invokeBackend } from "../../platform/tauriBridge";
import type {
  AiPromptTemplate,
  BankDetailResponse,
  BankMemoryAnalytics,
  DownloadOfficialBankInput,
  ExamConfigInput,
  ExamSessionDetail,
  ExamSessionSummary,
  ExportBankInput,
  ExportBankResult,
  GradeExamSubjectiveInput,
  ImportCommitInput,
  ImportCommitResult,
  ImportPreviewInput,
  ImportPreviewResult,
  OfficialBankCatalogResponse,
  OfficialBankDownloadPayload,
  PracticeAnswerChangeResult,
  PracticeSessionDetail,
  PracticeSessionSlot,
  QuestionBankOverviewSummary,
  QuestionBankSummary,
  QuestionItem,
  QuestionStateView,
  RateMemoryInput,
  RateMemoryResult,
  FinalExamAnswer,
  SaveExamAnswerInput,
  SavePracticeSlotInput,
  SearchQuestionsInput,
  SearchQuestionsResult,
  StartPracticeInput,
  SubmitAnswerInput,
  SubmitAnswerResult,
  UpdateBankInput,
  UpsertQuestionInput,
} from "./types";

const EMPTY_OVERVIEW: QuestionBankOverviewSummary = {
  bankCount: 0,
  totalQuestions: 0,
  dueCount: 0,
  todayNewRemaining: 0,
  todayTotalRemaining: 0,
  wrongCount: 0,
  favoriteCount: 0,
  answeredToday: 0,
  primaryBankId: null,
  primaryBankName: null,
  nearestExamDays: null,
};

export const FALLBACK_AI_PROMPTS: readonly AiPromptTemplate[] = [
  {
    id: "raw-to-jsonl",
    title: "杂乱资料 / PDF 转标准题库",
    subtitle: "抗截断 JSONL，适配文理医工外语等任意学科资料一键入库",
    scenario: "已有 PDF / TXT / PPT / 复习提纲，想整理成可直接导入的刷题库",
    prompt: `请把我接下来发给你的学习资料 / 题库文档，严格整理为 **JSONL（每行一道题的 JSON 对象）** 格式，以便直接导入 SuperWZBC 刷题软件。

【必须严格遵守的输出规则】
1. 仅输出纯 JSONL 代码块，每行有且只有 1 个合法 JSON 对象，行尾不要加逗号，不要包成大数组 \`[...]\`，不要输出额外解释文字。
2. 键名统一使用极简约定：
   - \`t\`：底层答题交互类型，只能 5 选 1：\`"single"\`（单选）、\`"multi"\`（多选/不定项）、\`"judge"\`（判断/是非）、\`"blank"\`（填空/数值短答）、\`"open"\`（主观开放作答：涵盖简答、名词解释、论述、辨析、计算、案例分析、翻译、证明、代码题等）
   - \`tl\`：原卷题型名（选填；需要区分具体学科题型时填写，如 \`"名词解释"\`、\`"计算题"\`、\`"论述题"\`、\`"案例分析"\`、\`"翻译题"\`、\`"不定项选择"\`；常规单选/多选/判断/填空可省略）
   - \`c\`：章名称（无章节可留空字符串 \`""\`）
   - \`s\`：知识点小节（无小节可留空 \`""\`）
   - \`q\`：题干（去除原题号，保留必要符号）
   - \`o\`：选项文本数组（仅 \`single\`/\`multi\` 填写，不要带 \`A.\` 前缀；其他类型省略）
   - \`a\`：答案（\`single\` 用 \`"A"\`；\`multi\` 用 \`["A","C"]\`；\`judge\` 用 \`true\`/\`false\`；\`blank\` 用二维同义数组如 \`[["正"],["负"]]\`；\`open\` 用字符串）
   - \`e\`：解析（原资料有解析则保留，无解析请补充 1~2 句精炼要点）
3. 严禁篡改原题答案与数值；如果资料很长，单次最多输出 40 道题并在最后提示「已输出至第 X 题，回复『继续』输出下一批」。

下面是我提供的原始资料，请开始转换：`,
    sampleOutput: `{"t":"single","c":"第1章 概论","s":"基础概念","q":"CPU 直接执行的语言是（ ）。","o":["高级语言","汇编语言","机器语言","流程图"],"a":"C","e":"硬件仅直接译码机器语言指令。"}
{"t":"open","tl":"名词解释","c":"第4章 存储","s":"缓存机制","q":"简述局部性原理。","a":"包括时间局部性与空间局部性。","e":"局部性原理是 Cache 生效的理论基础。"}`,
  },
  {
    id: "enrich-explanations",
    title: "为无解析裸题补全解析与章节",
    subtitle: "给只有题干和答案的题补齐精炼解析、章与知识点标签",
    scenario: "已有纯题+答案，缺少解析或章节归类，想批量升级质量",
    prompt: `下面是一批缺少解析或章节分类的题目，请帮我核对并补充：
1. 保留原题干、题型与正确答案（若发现原答案明显有误，在解析开头用【纠错提醒】注明）；
2. 为每题归类 \`c\`（章名称）和 \`s\`（核心知识点小节），如有细分学科题型保留到 \`tl\`（如 \`"名词解释"\`、\`"计算题"\`、\`"论述题"\`）；
3. 为每题补充 \`e\`（1~3 句直击考点的精炼解析，指出为什么选该项或易错点）；
4. 严格以 **JSONL（每行一个 JSON 对象）** 输出，键名使用 \`t\`（\`single\`/\`multi\`/\`judge\`/\`blank\`/\`open\`）、可选 \`tl\` 及 \`c/s/q/o/a/e\`，不要输出外层数组或多余寒暄。导入本软件时选择「覆盖更新解析与章节」即可无损更新原题库且不丢刷题进度！

待补全的题目如下：`,
    sampleOutput: `{"t":"single","c":"第1章 概论","s":"基础概念","q":"CPU 直接执行的语言是（ ）。","o":["高级语言","汇编语言","机器语言","流程图"],"a":"C","e":"硬件仅直接译码机器语言指令。"}`,
  },
  {
    id: "notes-to-questions",
    title: "根据教材 / 课堂笔记智能出题",
    subtitle: "把复习提纲、重点笔记、PPT 讲义变成期末高频刷题库",
    scenario: "老师只发了 PPT 或复习提纲没有现成题库，需要针对考点出题",
    prompt: `请作为高校专业课出题老师，根据我提供的教材/笔记/PPT 讲义，提炼高频期末考点并生成高质量练习题，严格以 **JSONL（每行一个 JSON 对象）** 输出：

【出题要求】
1. 结合学科特点合理搭配单选（\`single\`）、多选（\`multi\`）、判断（\`judge\`）、填空（\`blank\`）与主观开放题（\`open\`，并按学科填写具体 \`tl\` 如 \`"名词解释"\`、\`"简答题"\`、\`"论述题"\`、\`"计算题"\`、\`"案例分析"\`、\`"翻译题"\`），总计 20~30 题；
2. 干扰项具备真实迷惑性（基于常见概念混淆），不要出现一眼假的凑数选项；
3. 每题必须标注 \`c\`（章）、\`s\`（知识点）和 \`e\`（详细解析），填空题支持同义词数组 \`a: [["答案1","同义答案"]]\`；
4. 严格每行 1 个合法 JSON 对象，不要加逗号，不要包成 JSON 数组，只输出代码块。

以下是我的课程重点与笔记：`,
    sampleOutput: `{"t":"open","tl":"名词解释","c":"第4章 存储","s":"缓存机制","q":"简述局部性原理。","a":"包括时间局部性与空间局部性。","e":"局部性原理是 Cache 生效的理论基础。"}`,
  },
  {
    id: "image-ocr-to-jsonl",
    title: "拍照 / 截图识题转 JSONL",
    subtitle: "手机拍试卷或截学习通题页，发给支持识图的 AI 一键转库",
    scenario: "纸质试卷、课后习题照片或网页截图，想快速录成电子题库",
    prompt: `请识别我上传图片中的所有题目（含题干、选项、标注答案与解析），转换为可直接导入刷题软件的 **JSONL（每行一道题）** 格式：

1. 精准还原文字、下标/上标尽量用 Unicode 符号（如 \`2⁸\`、\`log₂N\`、\`≤\`、\`≠\`、\`⊕\`、\`μs\`）；
2. 若图片未给答案，请你认真求解并填入 \`a\` 字段，同时在 \`e\` 中给出简洁推导过程；
3. 若题中含有无法纯文本表达的配图/图表，在题干末尾注明 \`【原题含配图，请对照讲义查看】\`；
4. 严格每行输出 1 个 JSON 对象，键名使用 \`t\`（\`single\`/\`multi\`/\`judge\`/\`blank\`/\`open\`）、可选 \`tl\`（原卷细分题型名如 \`"名词解释"\`、\`"计算题"\`、\`"论述题"\`）及 \`c\`、\`s\`、\`q\`、\`o\`、\`a\`、\`e\`，不输出外层数组或额外说明。`,
    sampleOutput: `{"t":"single","c":"第1章 概论","s":"基础概念","q":"CPU 直接执行的语言是（ ）。","o":["高级语言","汇编语言","机器语言","流程图"],"a":"C","e":"硬件仅直接译码机器语言指令。"}`,
  },
];

function previewUnavailable<T>(action: string): ApiResponse<T> {
  return {
    ok: false,
    code: "NOT_IMPLEMENTED",
    message: `浏览器预览模式暂不支持${action}，请在桌面端或 Android 客户端中使用`,
    data: null,
  };
}

export function getQuestionBankOverview(): Promise<
  ApiResponse<QuestionBankOverviewSummary>
> {
  return invokeBackend<QuestionBankOverviewSummary>(
    "qb_get_overview_summary",
    undefined,
    () => ({
      ok: true,
      code: "EMPTY",
      message: "尚未导入本地题库",
      data: { ...EMPTY_OVERVIEW },
    })
  );
}

export function importExamCandidates() {
  return invokeBackend<[string | null, import("./types").LinkedExamCandidate[]]>(
    "qb_import_exam_candidates", undefined,
    () => ({ ok: true, code: "EMPTY", message: "暂无可关联考试", data: [null, []] })
  );
}

export function listQuestionBanks(): Promise<
  ApiResponse<QuestionBankSummary[]>
> {
  return invokeBackend<QuestionBankSummary[]>("qb_list_banks", undefined, () => ({
    ok: true,
    code: "EMPTY",
    message: "还没有本地题库",
    data: [],
  }));
}

export function listOfficialBanks(
  forceRefresh = false
): Promise<ApiResponse<OfficialBankCatalogResponse>> {
  return invokeBackend<OfficialBankCatalogResponse>(
    "qb_list_official_banks",
    { input: { forceRefresh } },
    () => previewUnavailable("获取官方题库列表")
  );
}

export function downloadOfficialBankPublic(
  input: DownloadOfficialBankInput
): Promise<ApiResponse<OfficialBankDownloadPayload>> {
  return invokeBackend<OfficialBankDownloadPayload>(
    "qb_download_official_bank",
    { input },
    () => previewUnavailable("下载官方题库")
  );
}

export function getQuestionBankDetail(
  bankId: string
): Promise<ApiResponse<BankDetailResponse>> {
  return invokeBackend<BankDetailResponse>(
    "qb_get_bank_detail",
    { input: { bankId } },
    () => previewUnavailable("读取题库详情")
  );
}

export function getBankMemoryAnalytics(
  bankId?: string | null
): Promise<ApiResponse<BankMemoryAnalytics>> {
  const normalized = bankId?.trim() || undefined;
  return invokeBackend<BankMemoryAnalytics>(
    "qb_get_bank_memory_analytics",
    { input: { bankId: normalized } },
    () => previewUnavailable("读取艾宾浩斯记忆曲线")
  );
}

export function updateQuestionBank(
  input: UpdateBankInput
): Promise<ApiResponse<QuestionBankSummary>> {
  return invokeBackend<QuestionBankSummary>(
    "qb_update_bank",
    { input },
    () => previewUnavailable("保存题库设置")
  );
}

export function deleteQuestionBank(
  bankId: string
): Promise<ApiResponse<boolean>> {
  return invokeBackend<boolean>(
    "qb_delete_bank",
    { input: { bankId } },
    () => previewUnavailable("删除题库")
  );
}

export function resetQuestionBankProgress(
  bankId: string,
  scope: "all" | "wrong_only" = "all"
): Promise<ApiResponse<number>> {
  return invokeBackend<number>(
    "qb_reset_bank_progress",
    { input: { bankId, scope } },
    () => previewUnavailable("重置进度")
  );
}

export function listAiPrompts(): Promise<ApiResponse<AiPromptTemplate[]>> {
  return invokeBackend<AiPromptTemplate[]>("qb_list_ai_prompts", undefined, () => ({
    ok: true,
    code: "OK",
    message: "已加载 AI 提示词模板",
    data: FALLBACK_AI_PROMPTS.map((item) => ({ ...item })),
  }));
}

export function previewBankImport(
  input: ImportPreviewInput
): Promise<ApiResponse<ImportPreviewResult>> {
  return invokeBackend<ImportPreviewResult>(
    "qb_preview_import",
    { input },
    () => previewUnavailable("导入预检")
  );
}

export function commitBankImport(
  input: ImportCommitInput
): Promise<ApiResponse<ImportCommitResult>> {
  return invokeBackend<ImportCommitResult>(
    "qb_commit_import",
    { input },
    () => previewUnavailable("导入题库")
  );
}

export function upsertQuestion(
  input: UpsertQuestionInput
): Promise<ApiResponse<QuestionItem>> {
  return invokeBackend<QuestionItem>(
    "qb_upsert_question",
    { input },
    () => previewUnavailable("保存题目")
  );
}

export function deleteQuestion(
  questionId: string
): Promise<ApiResponse<boolean>> {
  return invokeBackend<boolean>(
    "qb_delete_question",
    { input: { questionId } },
    () => previewUnavailable("删除题目")
  );
}

export function searchQuestions(
  input: SearchQuestionsInput
): Promise<ApiResponse<SearchQuestionsResult>> {
  return invokeBackend<SearchQuestionsResult>(
    "qb_search_questions",
    { input },
    () => ({
      ok: true,
      code: "EMPTY",
      message: "没有找到匹配的题目",
      data: { items: [], totalMatched: 0, usedFts: false },
    })
  );
}

export function toggleQuestionFavorite(
  questionId: string,
  isFavorite?: boolean
): Promise<ApiResponse<QuestionStateView>> {
  return invokeBackend<QuestionStateView>(
    "qb_toggle_favorite",
    { input: { questionId, isFavorite } },
    () => previewUnavailable("收藏题目")
  );
}

export function updateQuestionNote(
  questionId: string,
  note: string
): Promise<ApiResponse<string | null>> {
  return invokeBackend<string | null>(
    "qb_update_note",
    { input: { questionId, note } },
    () => previewUnavailable("保存个人笔记")
  );
}

export function removeQuestionFromWrong(
  questionId: string
): Promise<ApiResponse<QuestionStateView>> {
  return invokeBackend<QuestionStateView>(
    "qb_remove_from_wrong",
    { input: { questionId } },
    () => previewUnavailable("移出错题本")
  );
}

export function startOrResumePractice(
  input: StartPracticeInput
): Promise<ApiResponse<PracticeSessionDetail>> {
  return invokeBackend<PracticeSessionDetail>(
    "qb_start_or_resume_session",
    { input },
    () => previewUnavailable("开始练习")
  );
}

export function submitPracticeAnswer(
  input: SubmitAnswerInput
): Promise<ApiResponse<SubmitAnswerResult>> {
  return invokeBackend<SubmitAnswerResult>(
    "qb_submit_answer",
    { input },
    () => previewUnavailable("提交答案")
  );
}

export function rateQuestionMemory(
  input: RateMemoryInput
): Promise<ApiResponse<RateMemoryResult>> {
  return invokeBackend<RateMemoryResult>(
    "qb_rate_memory",
    { input },
    () => previewUnavailable("记录记忆反馈")
  );
}

export function updatePracticeCursor(
  sessionId: string,
  slotId: string,
  markCompleted?: boolean
): Promise<ApiResponse<null>> {
  return invokeBackend<null>(
    "qb_update_session_cursor",
    { input: { sessionId, slotId, markCompleted } },
    () => ({ ok: true, code: "OK", message: "", data: null })
  );
}

export function savePracticeSlot(
  input: SavePracticeSlotInput
): Promise<ApiResponse<PracticeSessionSlot>> {
  return invokeBackend<PracticeSessionSlot>(
    "qb_save_practice_slot",
    { input },
    () => previewUnavailable("保存练习进度")
  );
}

export function markPracticeUnknown(
  sessionId: string,
  slotId: string,
  enqueueRetry: boolean,
  replaceLogId?: number
): Promise<ApiResponse<PracticeAnswerChangeResult>> {
  return invokeBackend<PracticeAnswerChangeResult>(
    "qb_mark_practice_unknown",
    { input: { sessionId, slotId, enqueueRetry, replaceLogId } },
    () => previewUnavailable("标记不会")
  );
}

export function undoPracticeAnswer(
  sessionId: string,
  slotId: string,
  expectedReviewLogId: number
): Promise<ApiResponse<PracticeAnswerChangeResult>> {
  return invokeBackend<PracticeAnswerChangeResult>(
    "qb_undo_practice_answer",
    { input: { sessionId, slotId, expectedReviewLogId } },
    () => previewUnavailable("撤销作答")
  );
}

export function abandonPracticeSession(
  sessionId: string
): Promise<ApiResponse<null>> {
  return invokeBackend<null>(
    "qb_abandon_session",
    { input: { sessionId } },
    () => ({ ok: true, code: "OK", message: "", data: null })
  );
}

export function startMockExam(
  input: ExamConfigInput
): Promise<ApiResponse<ExamSessionDetail>> {
  return invokeBackend<ExamSessionDetail>(
    "qb_start_exam",
    { input },
    () => previewUnavailable("生成模拟试卷")
  );
}

export function saveMockExamAnswer(
  input: SaveExamAnswerInput
): Promise<ApiResponse<null>> {
  return invokeBackend<null>(
    "qb_save_exam_answer",
    { input },
    () => ({ ok: true, code: "OK", message: "", data: null })
  );
}

export function submitMockExam(
  examId: string,
  elapsedSeconds: number,
  answers: FinalExamAnswer[]
): Promise<ApiResponse<ExamSessionDetail>> {
  return invokeBackend<ExamSessionDetail>(
    "qb_submit_exam",
    { input: { examId, elapsedSeconds, answers } },
    () => previewUnavailable("提交试卷")
  );
}

export function gradeMockExamSubjective(
  input: GradeExamSubjectiveInput
): Promise<ApiResponse<ExamSessionDetail>> {
  return invokeBackend<ExamSessionDetail>(
    "qb_grade_exam_subjective",
    { input },
    () => previewUnavailable("提交主观题自评")
  );
}

export function listMockExamHistory(
  bankId: string
): Promise<ApiResponse<ExamSessionSummary[]>> {
  return invokeBackend<ExamSessionSummary[]>(
    "qb_list_exam_history",
    { input: { bankId } },
    () => ({ ok: true, code: "EMPTY", message: "暂无模拟考记录", data: [] })
  );
}

export function getMockExamDetail(
  examId: string
): Promise<ApiResponse<ExamSessionDetail>> {
  return invokeBackend<ExamSessionDetail>(
    "qb_get_exam_detail",
    { input: { examId } },
    () => previewUnavailable("读取模拟考详情")
  );
}

export function abandonMockExam(
  examId: string
): Promise<ApiResponse<boolean>> {
  return invokeBackend<boolean>(
    "qb_abandon_exam",
    { input: { examId } },
    () => previewUnavailable("放弃未完成模拟考")
  );
}

export function exportQuestionBank(
  input: ExportBankInput
): Promise<ApiResponse<ExportBankResult>> {
  return invokeBackend<ExportBankResult>(
    "qb_export_bank",
    { input },
    () => previewUnavailable("导出题库")
  );
}

export async function readTextFromClipboard(): Promise<string | null> {
  if (typeof navigator !== "undefined" && navigator.clipboard?.readText) {
    try {
      return await navigator.clipboard.readText();
    } catch {
      return null;
    }
  }
  return null;
}

export function triggerTextFileDownload(
  fileName: string,
  content: string,
  mimeType = "text/plain;charset=utf-8"
): boolean {
  if (
    typeof document === "undefined" ||
    typeof Blob === "undefined" ||
    typeof URL === "undefined" ||
    typeof URL.createObjectURL !== "function"
  ) {
    return false;
  }
  try {
    const blob = new Blob([content], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = fileName;
    a.style.display = "none";
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    return true;
  } catch {
    return false;
  }
}
