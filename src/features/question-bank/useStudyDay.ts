import { useEffect, useState } from "react";
import { getShanghaiDateKey, msUntilNextShanghaiMidnight } from "../../shared/time";

/** 北京时间换日，后台暂停定时器的设备在回到前台时补查。 */
export function useStudyDay(enabled = true) {
  const [day, setDay] = useState(() => getShanghaiDateKey());
  useEffect(() => {
    if (!enabled) return;
    let timer: number;
    const refresh = () => {
      window.clearTimeout(timer);
      setDay(getShanghaiDateKey());
      timer = window.setTimeout(refresh, msUntilNextShanghaiMidnight());
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") refresh();
    };
    refresh();
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", refresh);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", refresh);
    };
  }, [enabled]);
  return day;
}
