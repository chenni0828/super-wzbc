import { useRef } from "react";

/**
 * 仅在指标卡主数值相对于首次挂载值发生变化时触发轻滑过渡，
 * 避免切换 Tab 命中缓存时与卡片入场动画叠加闪烁。
 */
export function useMetricValueMotion(valueKey: string): {
  motionKey: string;
  animate: boolean;
} {
  const initialKeyRef = useRef(valueKey);
  const changedRef = useRef(false);

  if (valueKey !== initialKeyRef.current) {
    changedRef.current = true;
  }

  return {
    motionKey: valueKey,
    animate: changedRef.current,
  };
}
