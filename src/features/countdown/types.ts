export type CountdownCategory = "study" | "holiday" | "life" | "anniversary";

export type CountdownRepeatRule = "none" | "weekly" | "monthly" | "yearly";

export interface CountdownItem {
  id: string;
  title: string;
  targetDate: string;
  category: CountdownCategory;
  repeatRule: CountdownRepeatRule;
  startDate: string | null;
  includeStartDay: boolean;
  isPinned: boolean;
  note: string | null;
  sourceExamRef: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CountdownUpsertInput {
  id?: string | null;
  title: string;
  targetDate: string;
  category: CountdownCategory;
  repeatRule: CountdownRepeatRule;
  startDate?: string | null;
  includeStartDay: boolean;
  isPinned: boolean;
  note?: string | null;
  sourceExamRef?: string | null;
}

export interface CountdownExamCandidate {
  refKey: string;
  courseName: string;
  examName: string;
  examDate: string;
  startsAt: string;
  location: string | null;
}

export interface CountdownOverviewSummary {
  totalCount: number;
  upcomingCount: number;
  featuredItem: CountdownItem | null;
  featuredEffectiveDate: string | null;
  featuredDaysDiff: number | null;
}

export interface CountdownCategoryMeta {
  id: CountdownCategory;
  label: string;
}

export const COUNTDOWN_CATEGORIES: readonly CountdownCategoryMeta[] = [
  { id: "study", label: "学业" },
  { id: "holiday", label: "假期" },
  { id: "life", label: "生活" },
  { id: "anniversary", label: "纪念" },
];

export const COUNTDOWN_CATEGORY_LABELS: Record<CountdownCategory, string> = {
  study: "学业",
  holiday: "假期",
  life: "生活",
  anniversary: "纪念",
};

export interface CountdownRepeatOption {
  value: CountdownRepeatRule;
  label: string;
  shortLabel: string;
}

export const COUNTDOWN_REPEAT_OPTIONS: readonly CountdownRepeatOption[] = [
  { value: "none", label: "不重复", shortLabel: "" },
  { value: "weekly", label: "每周重复", shortLabel: "每周" },
  { value: "monthly", label: "每月重复", shortLabel: "每月" },
  { value: "yearly", label: "每年重复", shortLabel: "每年" },
];

export const COUNTDOWN_REPEAT_SHORT_LABELS: Record<CountdownRepeatRule, string> = {
  none: "",
  weekly: "每周重复",
  monthly: "每月重复",
  yearly: "每年重复",
};

export interface CountdownPreset {
  id: string;
  label: string;
  title: string;
  category: CountdownCategory;
  repeatRule: CountdownRepeatRule;
  includeStartDay?: boolean;
}

export const COUNTDOWN_PRESETS: readonly CountdownPreset[] = [
  {
    id: "cet",
    label: "英语四六级",
    title: "英语四六级考试",
    category: "study",
    repeatRule: "none",
  },
  {
    id: "kaoyan",
    label: "考研初试",
    title: "考研初试",
    category: "study",
    repeatRule: "none",
  },
  {
    id: "finals",
    label: "期末周",
    title: "期末考试周",
    category: "study",
    repeatRule: "none",
  },
  {
    id: "vacation",
    label: "寒暑假",
    title: "寒暑假放假",
    category: "holiday",
    repeatRule: "none",
  },
  {
    id: "defense",
    label: "毕业答辩",
    title: "毕业论文答辩",
    category: "study",
    repeatRule: "none",
  },
  {
    id: "birthday",
    label: "生日纪念",
    title: "生日",
    category: "anniversary",
    repeatRule: "yearly",
  },
];
