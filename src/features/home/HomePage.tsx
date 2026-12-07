import type { ToolboxFeatureId } from "../../app/navigation";
import type { ViewportMode } from "../../platform/viewport";
import { ElectricityMetricCard } from "../electricity";
import { ScheduleBoard } from "../schedule";
import { TasksMetricCard } from "../tasks";
import "./HomePage.css";

interface HomePageProps {
  viewport: ViewportMode;
  onOpenToolboxFeature: (featureId: ToolboxFeatureId) => void;
  onOpenAccountCenter: () => void;
}

export function HomePage({
  viewport,
  onOpenToolboxFeature,
  onOpenAccountCenter,
}: HomePageProps) {
  return (
    <div className="home-page">
      <ScheduleBoard
        viewport={viewport}
        onOpenAccountCenter={onOpenAccountCenter}
        onOpenScheduleEditor={() => onOpenToolboxFeature("schedule-editor")}
      />

      <section className="home-metrics" aria-label="快捷指标">
        <ElectricityMetricCard
          onOpenDetail={() => onOpenToolboxFeature("electricity")}
        />
        <TasksMetricCard onOpenDetail={() => onOpenToolboxFeature("tasks")} />
      </section>
    </div>
  );
}
