export const LETTERS = Array.from("ABCDEFGHIJKLMNOPQRSTUVWXYZ");

export function remapChoice(key: string, removedIndex: number) {
  const index = LETTERS.indexOf(key);
  if (index < 0 || index === removedIndex) return "";
  return LETTERS[index > removedIndex ? index - 1 : index];
}

export function remapMultiple(keys: string[], removedIndex: number) {
  // 删除正确项时要求重新选定答案，避免静默保存残缺的多选答案。
  return keys.includes(LETTERS[removedIndex])
    ? []
    : keys.map(key => remapChoice(key, removedIndex));
}
