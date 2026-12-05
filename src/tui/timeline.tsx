import type { TimelineView } from "../core/monitor/model-types";
import { InspectFrame, InspectRow } from "./inspect-frame";
import type { Theme } from "./theme";

/** Draws the run's timeline cells, ticks and legend. */
export function Timeline({
  timeline,
  width,
  colors,
}: {
  timeline: TimelineView;
  width: number;
  colors: Theme;
}) {
  const lines = [
    timeline.cells.map((cell) => colors.paint(cell.glyph, cell.tone)).join(""),
    colors.paint(timeline.ticks, "muted"),
    colors.paint(timeline.legend, "muted"),
  ];
  return (
    <InspectFrame title={timeline.label} width={width} height={lines.length + 2} colors={colors}>
      {lines
        .map((text, position) => ({ text, id: `track:${position}` }))
        .map(({ text, id }) => (
          <InspectRow key={id} text={text} width={width} colors={colors} />
        ))}
    </InspectFrame>
  );
}
