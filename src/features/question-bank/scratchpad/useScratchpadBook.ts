import { useCallback, useEffect, useState } from "react";
import { invalidateMemorySnapshot, readMemorySnapshot, writeMemorySnapshot } from "../../../shared/snapshotCache";
import type { ScratchpadBook } from "./drawing";

type Round = `practice:${string}` | `exam:${string}`;
type PausedBooks = Map<Round, ScratchpadBook>;
const cacheKey = (bankId: string) => `qb.scratchpads:${bankId}`;

export function discardScratchpads(bankId: string, round?: Round) {
  const key = cacheKey(bankId);
  const paused = readMemorySnapshot<PausedBooks>(key);
  if (!paused) return;
  if (round) paused.delete(round);
  if (!round || !paused.size) invalidateMemorySnapshot(key);
}

/** 只有成功暂离的轮次才放入内存快照。恢复时取回，结算/交卷后随页面释放。 */
export function useScratchpadBook(bankId: string, round: Round) {
  const key = cacheKey(bankId);
  const [book] = useState<ScratchpadBook>(() =>
    readMemorySnapshot<PausedBooks>(key)?.get(round) ?? new Map()
  );
  useEffect(() => discardScratchpads(bankId, round), [bankId, round]);

  const pause = useCallback(() => {
    if (!book.size) return;
    const paused = readMemorySnapshot<PausedBooks>(key) ?? new Map<Round, ScratchpadBook>();
    paused.set(round, book);
    writeMemorySnapshot(key, paused);
  }, [book, key, round]);

  return { book, pause };
}
