import type { ToolboxFeatureId } from "../../app/navigation";
import type { ViewportMode } from "../../platform/viewport";
import { ElectricityMetricCard } from "../electricity";
import { LibrarySeatMetricCard } from "../library-seat";
import { ScheduleBoard } from "../schedule";
import { TasksMetricCard } from "../tasks";
import "./HomePage.css";

interface HomePageProps {
  viewport: ViewportMode;
  dataRevision?: number;
  onOpenToolboxFeature: (featureId: ToolboxFeatureId) => void;
  onOpenAccountCenter: () => void;
}

export function HomePage({
  viewport,
  dataRevision = 0,
  onOpenToolboxFeature,
  onOpenAccountCenter,
}: HomePageProps) {
  return (
    <div className="home-page">
      <ScheduleBoard
        viewport={viewport}
        refreshKey={dataRevision}
        onOpenAccountCenter={onOpenAccountCenter}
        onOpenScheduleEditor={() => onOpenToolboxFeature("schedule-editor")}
      />

      <section className="home-metrics" aria-label="快捷指标">
        <ElectricityMetricCard
          refreshKey={dataRevision}
          onOpenDetail={() => onOpenToolboxFeature("electricity")}
        />
        <TasksMetricCard
          refreshKey={dataRevision}
          onOpenDetail={() => onOpenToolboxFeature("tasks")}
        />
      </section>

      <LibrarySeatMetricCard
        refreshKey={dataRevision}
        onOpenDetail={() => onOpenToolboxFeature("library-seat")}
      />
    </div>
  );
}
