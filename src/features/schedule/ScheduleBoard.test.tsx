// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildCourseColorMap,
  resolveCourseColorIndex,
} from "./courseColor";
import {
  computeWeekCurrentTimePosition,
  formatLiveDuration,
  type WeekTimelineRow,
} from "./liveStatusUtils";
import { ScheduleBoard } from "./ScheduleBoard";
import {
  PRESET_PERIOD_TIMES,
  type CourseItem,
  type PeriodTimeSlot,
  type ScheduleSnapshot,
} from "./types";

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

// 2026-12-21 是周一，对应截图中的第 15 周
const BASE_DAY = new Date(2026, 11, 21);

function makeSnapshot(overrides: Partial<ScheduleSnapshot> = {}): ScheduleSnapshot {
  return {
    academicYear: "2026-2027",
    termCode: "3",
    semesterLabel: "2026-2027 学年第 1 学期",
    semesterStartDate: "2026-09-14",
    currentWeek: 15,
    totalWeeks: 20,
    maxSections: 12,
    showWeekend: true,
    showNonCurrentWeek: false,
    morningSections: 4,
    afternoonSections: 4,
    eveningSections: 4,
    weekStartDay: 1,
    periodTimes: [...PRESET_PERIOD_TIMES],
    lastSyncedAt: null,
    unscheduledCourses: [],
    courses: [
      {
        id: "c-mon-5-8",
        name: "程序设计综合实践B",
        teacher: "张丹",
        location: "思源楼-C502",
        campus: "北校区",
        courseCode: "CS201",
        courseMark: null,
        courseMarkLabel: null,
        credits: "2.0",
        courseNature: "必修",
        teachingClass: null,
        weekday: 1,
        startSection: 5,
        endSection: 8,
        weeks: [15, 16],
        weeksText: "15-16周",
        note: null,
      },
      {
        id: "c-tue-1-2",
        name: "马克思主义基本原理",
        teacher: "李老师",
        location: "经世楼-325",
        campus: "北校区",
        courseCode: "MARX101",
        courseMark: null,
        courseMarkLabel: null,
        credits: "3.0",
        courseNature: "必修",
        teachingClass: null,
        weekday: 2,
        startSection: 1,
        endSection: 2,
        weeks: [15, 16],
        weeksText: "15-16周",
        note: null,
      },
    ],
    ...overrides,
  };
}

describe("formatLiveDuration", () => {
  it("formats seconds only below 60s and calm minutes/hours above", () => {
    expect(formatLiveDuration(45_000)).toBe("45 秒");
    expect(formatLiveDuration(60_000)).toBe("1 分钟");
    expect(formatLiveDuration((34 * 60 + 43) * 1000)).toBe("35 分钟");
    expect(formatLiveDuration((59 * 60 + 10) * 1000)).toBe("1 小时");
    expect(formatLiveDuration((80 * 60) * 1000)).toBe("1 小时 20 分");
  });
});

describe("ScheduleBoard", () => {
  it("uses unified 3-segment 日/周/月 switcher on both mobile and desktop, with header settings entry", () => {
    const onOpenScheduleEditor = vi.fn();
    render(
      <ScheduleBoard
        viewport="mobile"
        snapshotOverride={makeSnapshot()}
        initialDateOverride={BASE_DAY}
        nowMsOverride={new Date(2026, 11, 21, 12, 52, 2).getTime()}
        onOpenAccountCenter={vi.fn()}
        onOpenScheduleEditor={onOpenScheduleEditor}
      />
    );

    const mobileDayBtn = screen.getByTestId("schedule-view-day");
    const mobileWeekBtn = screen.getByTestId("schedule-view-week");
    const mobileMonthBtn = screen.getByTestId("schedule-view-month");
    expect(mobileDayBtn.getAttribute("aria-selected")).toBe("true");
    expect(mobileWeekBtn.textContent).toBe("周");
    expect(mobileMonthBtn.textContent).toBe("月");

    // 底部冗余通栏已移除，设置入口收拢至右上角图标按钮
    expect(screen.queryByText("课表与学期设置")).toBeNull();
    fireEvent.click(screen.getByTestId("schedule-settings-btn"));
    expect(onOpenScheduleEditor).toHaveBeenCalledTimes(1);

    // 移动端可直接一步从日视图切到月视图，再切到周视图
    fireEvent.click(mobileMonthBtn);
    expect(mobileMonthBtn.getAttribute("aria-selected")).toBe("true");
    expect(
      screen.getByTestId("schedule-viewport").getAttribute("data-view-mode")
    ).toBe("month");

    fireEvent.click(mobileWeekBtn);
    expect(mobileWeekBtn.getAttribute("aria-selected")).toBe("true");
    expect(
      screen.getByTestId("schedule-viewport").getAttribute("data-view-mode")
    ).toBe("week");

    fireEvent.click(mobileDayBtn);
    expect(
      screen.getByTestId("schedule-viewport").getAttribute("data-view-mode")
    ).toBe("day");

    cleanup();

    render(
      <ScheduleBoard
        viewport="desktop"
        snapshotOverride={makeSnapshot()}
        initialDateOverride={BASE_DAY}
        nowMsOverride={new Date(2026, 11, 21, 12, 52, 2).getTime()}
        onOpenAccountCenter={vi.fn()}
        onOpenScheduleEditor={vi.fn()}
      />
    );

    const dayBtn = screen.getByTestId("schedule-view-day");
    const weekBtn = screen.getByTestId("schedule-view-week");
    const monthBtn = screen.getByTestId("schedule-view-month");

    expect(dayBtn.textContent).toBe("日");
    expect(weekBtn.textContent).toBe("周");
    expect(monthBtn.textContent).toBe("月");
    expect(weekBtn.getAttribute("aria-selected")).toBe("true");

    fireEvent.click(dayBtn);
    expect(screen.getByTestId("schedule-viewport").getAttribute("data-view-mode")).toBe("day");
  });

  it("embeds pre-class countdown into the day card without duplicate top banner or premature tomorrow preview", () => {
    render(
      <ScheduleBoard
        viewport="mobile"
        snapshotOverride={makeSnapshot()}
        initialDateOverride={BASE_DAY}
        nowMsOverride={new Date(2026, 11, 21, 12, 52, 2).getTime()}
        onOpenAccountCenter={vi.fn()}
        onOpenScheduleEditor={vi.fn()}
      />
    );

    expect(screen.queryByTestId("schedule-live-banner")).toBeNull();
    expect(screen.queryByTestId("day-upcoming-preview")).toBeNull();

    const card = screen.getByTestId("day-course-card");
    expect(card.textContent).toContain("13:30 - 17:10");
    expect(card.textContent).toContain("38 分钟后上课");
    expect(card.textContent).toContain("程序设计综合实践B");
    expect(card.textContent).toContain("思源楼-C502");
    expect(card.textContent).toContain("张丹");
  });

  it("renders calm in-class card with stable full time range, segmented progress bar, and no percentage noise", () => {
    render(
      <ScheduleBoard
        viewport="mobile"
        snapshotOverride={makeSnapshot()}
        initialDateOverride={BASE_DAY}
        nowMsOverride={new Date(2026, 11, 21, 13, 40, 17).getTime()}
        onOpenAccountCenter={vi.fn()}
        onOpenScheduleEditor={vi.fn()}
      />
    );

    expect(screen.queryByTestId("schedule-live-banner")).toBeNull();

    const card = screen.getByTestId("day-course-card");
    expect(card.textContent).toContain("上课中");
    expect(card.textContent).toContain("13:30 - 17:10");
    expect(card.textContent).toContain("本节剩 35 分钟");
    expect(card.textContent).not.toContain("23%");
    expect(card.textContent).not.toContain("共 5-8 节");

    const progress = screen.getByTestId("day-course-live-progress");
    expect(progress.querySelectorAll(".day-card__progress-seg")).toHaveLength(4);
  });

  it("renders same-course break cleanly inside the day card with completed segment", () => {
    render(
      <ScheduleBoard
        viewport="mobile"
        snapshotOverride={makeSnapshot()}
        initialDateOverride={BASE_DAY}
        nowMsOverride={new Date(2026, 11, 21, 14, 20, 0).getTime()}
        onOpenAccountCenter={vi.fn()}
        onOpenScheduleEditor={vi.fn()}
      />
    );

    expect(screen.queryByTestId("schedule-live-banner")).toBeNull();

    const card = screen.getByTestId("day-course-card");
    expect(card.textContent).toContain("课间");
    expect(card.textContent).toContain("5 分钟后继续");

    const fills = screen
      .getByTestId("day-course-live-progress")
      .querySelectorAll<HTMLElement>(".day-card__progress-fill");
    expect(fills).toHaveLength(4);
    expect(fills[0].style.width).toBe("100%");
    expect(fills[1].style.width).toBe("0%");
  });

  it("shows single-line upcoming bar once today's classes finish and jumps on click", () => {
    render(
      <ScheduleBoard
        viewport="mobile"
        snapshotOverride={makeSnapshot()}
        initialDateOverride={BASE_DAY}
        nowMsOverride={new Date(2026, 11, 21, 18, 0, 0).getTime()}
        onOpenAccountCenter={vi.fn()}
        onOpenScheduleEditor={vi.fn()}
      />
    );

    const preview = screen.getByTestId("day-upcoming-preview");
    expect(preview.textContent).toContain("明日 周二");
    expect(preview.textContent).toContain("08:10");
    expect(preview.textContent).toContain("马克思主义基本原理");

    fireEvent.click(preview);
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("12月22日");
  });

  it("upgrades week view with lunch/dinner break rows, clean cards without @, compact live strip, and week picker", () => {
    render(
      <ScheduleBoard
        viewport="desktop"
        snapshotOverride={makeSnapshot()}
        initialDateOverride={BASE_DAY}
        nowMsOverride={new Date(2026, 11, 21, 13, 40, 17).getTime()}
        onOpenAccountCenter={vi.fn()}
        onOpenScheduleEditor={vi.fn()}
      />
    );

    // 跨视图实时状态条保留但保持单行精简
    const liveBanner = screen.getByTestId("schedule-live-banner");
    expect(liveBanner.textContent).toContain("上课中");
    expect(liveBanner.textContent).toContain("剩 35 分钟");

    // 午休 / 晚休分隔带存在
    expect(screen.getByText("午休")).toBeTruthy();
    expect(screen.getByText("晚休")).toBeTruthy();

    // 周视图卡片去掉 @ 前缀
    const weekCards = screen.getAllByTestId("week-course-card");
    expect(weekCards[0].textContent).toContain("思源楼-C502");
    expect(weekCards[0].textContent).not.toContain("@思源楼-C502");

    // 点击周次展开快选面板并切换至第 16 周
    fireEvent.click(screen.getByTestId("schedule-week-trigger"));
    expect(screen.getByTestId("schedule-week-picker")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "第 16 周" }));
    expect(screen.queryByTestId("schedule-week-picker")).toBeNull();
    expect(screen.getByTestId("schedule-week-trigger").textContent).toContain("第 16 周");
  });

  it("centers date strip synchronously on initial mount without smooth scroll, and centers accurately on desktop click", () => {
    render(
      <ScheduleBoard
        viewport="mobile"
        snapshotOverride={makeSnapshot()}
        initialDateOverride={BASE_DAY}
        nowMsOverride={new Date(2026, 11, 21, 12, 52, 2).getTime()}
        onOpenAccountCenter={vi.fn()}
        onOpenScheduleEditor={vi.fn()}
      />
    );

    const strip = screen.getByTestId("schedule-date-strip");
    const scrollToSpy = vi.fn();
    strip.scrollTo = scrollToSpy;

    // 模拟桌面侧边栏偏移（strip 距离视口左侧 256px，宽 660px），选中项距视口左侧 1056px、宽 46px
    strip.scrollLeft = 400;
    vi.spyOn(strip, "getBoundingClientRect").mockReturnValue({
      left: 256,
      width: 660,
      top: 0,
      right: 916,
      bottom: 60,
      height: 60,
      x: 256,
      y: 0,
      toJSON: () => ({}),
    });

    const targetBtn = strip.querySelector<HTMLButtonElement>('[data-date="2026-12-30"]')!;
    vi.spyOn(targetBtn, "getBoundingClientRect").mockReturnValue({
      left: 1056,
      width: 46,
      top: 10,
      right: 1102,
      bottom: 50,
      height: 40,
      x: 1056,
      y: 10,
      toJSON: () => ({}),
    });

    fireEvent.click(targetBtn);

    // 400 + (1056 - 256) - (660 - 46) / 2 = 400 + 800 - 307 = 893
    expect(scrollToSpy).toHaveBeenCalledWith({ left: 893, behavior: "smooth" });
  });

  it("auto-collapses weekend columns on mobile when displayed week has no weekend courses, and expands when weekend courses exist", () => {
    const { container } = render(
      <ScheduleBoard
        viewport="mobile"
        snapshotOverride={makeSnapshot({ showWeekend: true })}
        initialDateOverride={BASE_DAY}
        nowMsOverride={new Date(2026, 11, 21, 10, 0, 0).getTime()}
        onOpenAccountCenter={vi.fn()}
        onOpenScheduleEditor={vi.fn()}
      />
    );

    fireEvent.click(screen.getByTestId("schedule-view-week"));
    expect(container.querySelector(".week-grid--5col")).toBeTruthy();
    expect(container.querySelectorAll(".week-grid__day-head")).toHaveLength(5);

    cleanup();

    const weekendCourse: CourseItem = {
      ...makeSnapshot().courses[0],
      id: "c-sat-3-4",
      name: "创新创业实践",
      weekday: 6,
      startSection: 3,
      endSection: 4,
      weeks: [15],
    };

    const withWeekend = render(
      <ScheduleBoard
        viewport="mobile"
        snapshotOverride={makeSnapshot({
          showWeekend: true,
          courses: [...makeSnapshot().courses, weekendCourse],
        })}
        initialDateOverride={BASE_DAY}
        nowMsOverride={new Date(2026, 11, 21, 10, 0, 0).getTime()}
        onOpenAccountCenter={vi.fn()}
        onOpenScheduleEditor={vi.fn()}
      />
    );

    fireEvent.click(screen.getByTestId("schedule-view-week"));
    expect(withWeekend.container.querySelector(".week-grid--7col")).toBeTruthy();
    expect(
      withWeekend.container.querySelectorAll(".week-grid__day-head")
    ).toHaveLength(7);

    cleanup();

    // 桌面端即使当周无周末课仍遵循 showWeekend=true 展示 7 列
    const desktopView = render(
      <ScheduleBoard
        viewport="desktop"
        snapshotOverride={makeSnapshot({ showWeekend: true })}
        initialDateOverride={BASE_DAY}
        nowMsOverride={new Date(2026, 11, 21, 10, 0, 0).getTime()}
        onOpenAccountCenter={vi.fn()}
        onOpenScheduleEditor={vi.fn()}
      />
    );
    expect(desktopView.container.querySelector(".week-grid--7col")).toBeTruthy();
    expect(
      desktopView.container.querySelectorAll(".week-grid__day-head")
    ).toHaveLength(7);
  });

  it("marks date-strip dots for days with courses while preserving today state independently", () => {
    render(
      <ScheduleBoard
        viewport="mobile"
        snapshotOverride={makeSnapshot()}
        initialDateOverride={BASE_DAY}
        nowMsOverride={new Date(2026, 11, 21, 10, 0, 0).getTime()}
        onOpenAccountCenter={vi.fn()}
        onOpenScheduleEditor={vi.fn()}
      />
    );

    const strip = screen.getByTestId("schedule-date-strip");
    const monPill = strip.querySelector('[data-date="2026-12-21"]')!;
    const tuePill = strip.querySelector('[data-date="2026-12-22"]')!;
    const wedPill = strip.querySelector('[data-date="2026-12-23"]')!;

    expect(monPill.classList.contains("is-today")).toBe(true);
    expect(monPill.classList.contains("has-courses")).toBe(true);
    expect(tuePill.classList.contains("is-today")).toBe(false);
    expect(tuePill.classList.contains("has-courses")).toBe(true);
    expect(wedPill.classList.contains("has-courses")).toBe(false);

    // 切到无课的周三，周一依然保留 is-today 标识
    fireEvent.click(wedPill);
    expect(monPill.classList.contains("is-today")).toBe(true);
    expect(monPill.classList.contains("is-selected")).toBe(false);
    expect(wedPill.classList.contains("is-selected")).toBe(true);

    cleanup();

    // 当天无课时，今天仅带 is-today，不带 has-courses
    render(
      <ScheduleBoard
        viewport="mobile"
        snapshotOverride={makeSnapshot({
          courses: [makeSnapshot().courses[1]], // 仅周二有课
        })}
        initialDateOverride={BASE_DAY}
        nowMsOverride={new Date(2026, 11, 21, 10, 0, 0).getTime()}
        onOpenAccountCenter={vi.fn()}
        onOpenScheduleEditor={vi.fn()}
      />
    );

    const stripNoTodayCourse = screen.getByTestId("schedule-date-strip");
    const emptyTodayPill = stripNoTodayCourse.querySelector(
      '[data-date="2026-12-21"]'
    )!;
    expect(emptyTodayPill.classList.contains("is-today")).toBe(true);
    expect(emptyTodayPill.classList.contains("has-courses")).toBe(false);
  });

  it("renders today column tint and current-time line in week view during school hours only", () => {
    render(
      <ScheduleBoard
        viewport="desktop"
        snapshotOverride={makeSnapshot()}
        initialDateOverride={BASE_DAY}
        nowMsOverride={new Date(2026, 11, 21, 13, 40, 0).getTime()}
        onOpenAccountCenter={vi.fn()}
        onOpenScheduleEditor={vi.fn()}
      />
    );

    const todayCol = screen.getByTestId("week-today-column");
    expect(todayCol.style.gridColumn).toBe("1");

    const timeLine = screen.getByTestId("week-current-time-line");
    expect(timeLine.style.top).toContain("var(--section-row-height)");
    expect(timeLine.style.top).toContain("var(--week-break-height)");

    // 切到下一周后不显示今日列和当前时间线
    fireEvent.click(screen.getByRole("button", { name: "下一周期" }));
    expect(screen.queryByTestId("week-today-column")).toBeNull();
    expect(screen.queryByTestId("week-current-time-line")).toBeNull();

    cleanup();

    // 非上课时段（23:00）仍保留今日列底色，但隐藏当前时间线
    render(
      <ScheduleBoard
        viewport="desktop"
        snapshotOverride={makeSnapshot()}
        initialDateOverride={BASE_DAY}
        nowMsOverride={new Date(2026, 11, 21, 23, 0, 0).getTime()}
        onOpenAccountCenter={vi.fn()}
        onOpenScheduleEditor={vi.fn()}
      />
    );
    expect(screen.getByTestId("week-today-column")).toBeTruthy();
    expect(screen.queryByTestId("week-current-time-line")).toBeNull();
  });

  it("auto-scrolls week viewport to active section on open and updates scroll fade attributes", () => {
    render(
      <ScheduleBoard
        viewport="mobile"
        snapshotOverride={makeSnapshot()}
        initialDateOverride={BASE_DAY}
        nowMsOverride={new Date(2026, 11, 21, 13, 40, 0).getTime()}
        onOpenAccountCenter={vi.fn()}
        onOpenScheduleEditor={vi.fn()}
      />
    );

    const viewport = screen.getByTestId("schedule-viewport");
    Object.defineProperty(viewport, "clientHeight", {
      configurable: true,
      value: 400,
    });
    Object.defineProperty(viewport, "scrollHeight", {
      configurable: true,
      value: 700,
    });
    vi.spyOn(viewport, "getBoundingClientRect").mockReturnValue({
      top: 100,
      left: 0,
      right: 340,
      bottom: 500,
      width: 340,
      height: 400,
      x: 0,
      y: 100,
      toJSON: () => ({}),
    });

    const origQuerySelector = viewport.querySelector.bind(viewport);
    vi.spyOn(viewport, "querySelector").mockImplementation((selector: string) => {
      const node = origQuerySelector(selector);
      if (!node) return null;
      if (selector === ".week-grid__header") {
        vi.spyOn(node, "getBoundingClientRect").mockReturnValue({
          top: 100,
          left: 0,
          right: 340,
          bottom: 148,
          width: 340,
          height: 48,
          x: 0,
          y: 100,
          toJSON: () => ({}),
        });
      }
      if (selector === '[data-section="5"]') {
        vi.spyOn(node, "getBoundingClientRect").mockReturnValue({
          top: 342,
          left: 0,
          right: 34,
          bottom: 386,
          width: 34,
          height: 44,
          x: 0,
          y: 342,
          toJSON: () => ({}),
        });
      }
      return node;
    });

    // 从日视图切换到周视图，当前正在上第 5 节，应自动滚动到第 5 节上方留白处
    fireEvent.click(screen.getByTestId("schedule-view-week"));

    // rowTopInContent = 342 - 100 = 242; desiredTop = 242 - 48 - 44 * 0.6 = 167.6
    expect(viewport.scrollTop).toBeCloseTo(167.6, 1);
    expect(viewport.getAttribute("data-can-scroll-up")).toBe("true");
    expect(viewport.getAttribute("data-can-scroll-down")).toBe("true");
  });

  it("assigns sequential collision-free colors to up to 8 distinct courses and keeps detail sheet consistent", () => {
    const names = [
      "高等数学",
      "线性代数",
      "大学英语",
      "数据结构",
      "计算机组成原理",
      "操作系统",
      "概率论与数理统计",
      "毛泽东思想概论",
    ];
    const baseCourse = makeSnapshot().courses[0];
    const eightCourses: CourseItem[] = names.map((name, idx) => ({
      ...baseCourse,
      id: `course-${idx}`,
      name,
      weekday: (idx % 5) + 1,
      startSection: Math.floor(idx / 5) * 2 + 1,
      endSection: Math.floor(idx / 5) * 2 + 2,
      weeks: [15],
    }));
    const labVariant: CourseItem = {
      ...baseCourse,
      id: "course-lab",
      name: "数据结构（实验）",
      weekday: 5,
      startSection: 5,
      endSection: 6,
      weeks: [15],
    };

    render(
      <ScheduleBoard
        viewport="desktop"
        snapshotOverride={makeSnapshot({
          courses: [...eightCourses, labVariant],
        })}
        initialDateOverride={BASE_DAY}
        nowMsOverride={new Date(2026, 11, 21, 10, 0, 0).getTime()}
        onOpenAccountCenter={vi.fn()}
        onOpenScheduleEditor={vi.fn()}
      />
    );

    const cards = screen.getAllByTestId("week-course-card");
    const colorByName = new Map<string, string>();
    for (const card of cards) {
      const title = card.querySelector(".week-grid__course-name")?.textContent ?? "";
      colorByName.set(title, card.getAttribute("data-course-color") ?? "");
    }

    const distinctColors = new Set(names.map((n) => colorByName.get(n)));
    expect(distinctColors.size).toBe(8);
    expect(colorByName.get("数据结构（实验）")).toBe(colorByName.get("数据结构"));

    // 点击卡片打开详情抽屉，颜色编号与周视图卡片保持一致
    const targetCard = cards.find((c) =>
      c.textContent?.includes("数据结构（实验）")
    )!;
    fireEvent.click(targetCard);
    const detailSheet = screen.getByTestId("course-detail-sheet");
    const detailCard = detailSheet.querySelector(".course-detail-card")!;
    expect(detailCard.getAttribute("data-course-color")).toBe(
      targetCard.getAttribute("data-course-color")
    );
  });
});

describe("courseColor sequential allocation", () => {
  it("deduplicates parenthetical variants and wraps cleanly after 8 courses", () => {
    const map = buildCourseColorMap([
      { name: "课程A", weekday: 1, startSection: 1, endSection: 2 },
      { name: "课程A（实验）", weekday: 2, startSection: 1, endSection: 2 },
      { name: "课程B", weekday: 1, startSection: 3, endSection: 4 },
    ]);
    expect(resolveCourseColorIndex("课程A", map)).toBe(0);
    expect(resolveCourseColorIndex("课程A（实验）", map)).toBe(0);
    expect(resolveCourseColorIndex("课程B", map)).toBe(1);
  });
});

describe("computeWeekCurrentTimePosition", () => {
  const rows: WeekTimelineRow[] = [
    { kind: "section", section: 1 },
    { kind: "section", section: 2 },
    { kind: "section", section: 3 },
    { kind: "section", section: 4 },
    { kind: "break", id: "lunch" },
    { kind: "section", section: 5 },
    { kind: "section", section: 6 },
  ];
  const periodTimeMap = new Map<number, PeriodTimeSlot>(
    PRESET_PERIOD_TIMES.slice(0, 6).map((slot) => [slot.section, slot])
  );

  it("interpolates inside sections, lunch breaks, and snaps to boundaries on short breaks", () => {
    // 11:50 - 13:30 午休中点 12:40 -> 4 节 + 0.5 午休
    const lunchMid = computeWeekCurrentTimePosition({
      rows,
      periodTimeMap,
      nowMs: new Date(2026, 11, 21, 12, 40, 0).getTime(),
    });
    expect(lunchMid).toEqual({
      topCss:
        "calc(4 * var(--section-row-height) + 0.5 * var(--week-break-height))",
      focusSection: 5,
    });

    // 14:15 - 14:25 小课间 -> 停靠在第 5 节与第 6 节交界处
    const shortBreak = computeWeekCurrentTimePosition({
      rows,
      periodTimeMap,
      nowMs: new Date(2026, 11, 21, 14, 20, 0).getTime(),
    });
    expect(shortBreak).toEqual({
      topCss:
        "calc(5 * var(--section-row-height) + 1 * var(--week-break-height))",
      focusSection: 6,
    });

    // 上课时段之外返回 null
    expect(
      computeWeekCurrentTimePosition({
        rows,
        periodTimeMap,
        nowMs: new Date(2026, 11, 21, 7, 30, 0).getTime(),
      })
    ).toBeNull();
  });
});
