// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ImportBankModal } from "./ImportBankModal";

import { BankNoticeContext } from "./useBankNotice";

const notify = vi.fn();
const imported = vi.fn();
const { commit, refresh, candidates } = vi.hoisted(() => ({
  commit: vi.fn(), refresh: vi.fn(), candidates: vi.fn(),
}));
vi.mock("./api", async (original) => ({
  ...await original<typeof import("./api")>(),
  listAiPrompts: async () => ({ ok: true, data: [] }),
  previewBankImport: async () => ({ ok: false }),
  commitBankImport: commit,
  importExamCandidates: candidates,
}));
vi.mock("../exams/api", () => ({ refreshExams: refresh }));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

function openImport() {
  vi.stubGlobal("innerWidth", 360);
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  commit.mockResolvedValue({ ok: false, message: "导入失败" });
  render(<BankNoticeContext.Provider value={notify}>
    <ImportBankModal open banks={[]} onClose={vi.fn()} onImported={imported} />
  </BankNoticeContext.Provider>);
  expect(screen.getByTestId("qb-import-modal").className).toContain("sheet");
  fireEvent.change(screen.getByTestId("qb-import-bank-name"), { target: { value: "测试" } });
  fireEvent.change(screen.getByTestId("qb-import-textarea"), { target: { value: "demo" } });
  fireEvent.click(screen.getByTestId("qb-import-more-options-toggle"));
}

it("requires an explicit selection and retains it on import failure", async () => {
  const reference = { academicYear: "2098", termCode: "3", examTypeId: "1", examId: "exam" };
  const exam = { reference, courseName: "数学", examName: "期末", examDate: "2099-01-02",
    startsAt: "2099-01-02T08:00:00+08:00", endsAt: "2099-01-02T09:00:00+08:00" };
  candidates.mockResolvedValueOnce({ ok: true, data: [null, []] })
    .mockResolvedValue({ ok: true, data: ["fake", [exam]] });
  refresh.mockResolvedValue({ ok: true, message: "同步成功" });
  openImport();
  fireEvent.click(screen.getByText("教务联动"));
  await waitFor(() => expect(screen.getByText("同步考试").hasAttribute("disabled")).toBe(false));
  fireEvent.click(screen.getByTestId("qb-import-commit-btn"));
  expect(commit).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("同步考试"));
  const picker = screen.getByTestId("qb-linked-exam");
  await waitFor(() => expect(picker.hasAttribute("disabled")).toBe(false));
  fireEvent.click(picker);
  fireEvent.click(await screen.findByRole("option", { name: /数学/ }));
  fireEvent.click(screen.getByTestId("qb-import-commit-btn"));
  expect(commit.mock.calls[0][0]).toMatchObject({ linkedExam: reference, examAccountKey: "fake", targetExamDate: undefined });
  await waitFor(() => expect(notify).toHaveBeenCalledWith("导入失败", "error", expect.anything()));
  await waitFor(() => expect(screen.getByTestId("qb-import-commit-btn").hasAttribute("disabled")).toBe(false));
  expect(screen.getByText(/教务同步后自动/)).toBeTruthy();
  commit.mockResolvedValueOnce({ ok: true, data: { bankId: "demo", bankName: "测试", insertedCount: 1 } });
  fireEvent.click(screen.getByTestId("qb-import-commit-btn"));
  await waitFor(() => expect(imported).toHaveBeenCalledWith(expect.objectContaining({ bankId: "demo" })));
  expect(commit.mock.calls[1][0].linkedExam).toEqual(reference);
});

it.each(["", "2099-01-03"])("imports offline with date %s", async date => {
  openImport();
  fireEvent.change(screen.getByTestId("qb-import-exam-date"), { target: { value: date } });
  fireEvent.click(screen.getByTestId("qb-import-commit-btn"));
  await waitFor(() => expect(notify).toHaveBeenCalledWith("导入失败", "error", expect.anything()));
  expect(commit.mock.calls[0][0]).toMatchObject({ linkedExam: undefined, targetExamDate: date || undefined });
  expect(candidates).not.toHaveBeenCalled();
  expect(refresh).not.toHaveBeenCalled();
});
