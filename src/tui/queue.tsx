import { Box, Text } from "ink";
import type { AgentView } from "../agents";
import { denialChip } from "../denialview";
import { entryKind, statusLabel, type Entry, type Status } from "../state";
import { issueChip, receiveChip, riskChip, threadChip } from "../summary";

export interface Row {
  key: string;
  entry: Entry;
}

const STATUS_COLOR: Partial<Record<Status, string>> = {
  ready: "green",
  reviewing: "cyan",
  failed: "red",
  canceled: "red",
  skipped: "gray",
  approved: "green",
  "changes-requested": "red",
  commented: "yellow",
};

// Keep the cursor inside the visible window without jumping it to the middle
// on every move.
function windowStart(cursor: number, count: number, height: number): number {
  if (count <= height) return 0;
  return Math.max(0, Math.min(cursor - Math.floor(height / 2), count - height));
}

// A busy agent replaces the row's status; a done one, still holding its
// conversation, marks it.
function statusCell(
  key: string,
  entry: Entry,
  agent: AgentView,
): { text: string; color?: string } {
  if (agent === "working") return { text: "agent working", color: "cyan" };
  if (agent === "needs-you")
    return { text: "agent needs you", color: "yellow" };
  return {
    text: statusLabel(key, entry.status) + (agent === "done" ? " ◦" : ""),
    color: STATUS_COLOR[entry.status],
  };
}

export function Queue({
  rows,
  agentOf = () => null,
  cursor,
  height,
  empty = "No pending reviews — p polls GitHub, S syncs, q quits.",
}: {
  rows: Row[];
  agentOf?: (entry: Entry) => AgentView;
  cursor: number;
  height: number;
  empty?: string;
}) {
  if (rows.length === 0) {
    return (
      <Box paddingX={1}>
        <Text dimColor>{empty}</Text>
      </Box>
    );
  }
  const start = windowStart(cursor, rows.length, height);
  const label = (r: Row) => r.entry.name?.slice(0, 33) ?? r.key;
  const keyWidth = Math.min(
    34,
    Math.max(...rows.map((r) => label(r).length)) + 1,
  );
  // The other chips hold their column whether or not the row fills it, so the
  // grid stays a grid. This one is rarer than it is wide: with nothing in the
  // queue to show, its six columns go back to the title.
  const anyDenials = rows.some((r) => r.entry.denials?.length);
  return (
    <Box flexDirection="column">
      {rows.slice(start, start + height).map(({ key, entry }, i) => {
        const index = start + i;
        const selected = index === cursor;
        const flags = (entry.flags ?? []).map((f) => `+${f}`).join(" ");
        // A PR of the user's own counts its unresolved threads where a review
        // counts its issues; a run's summary fills in until a sync has looked.
        const mine = entryKind(key) === "mine";
        const chip = entry.threads
          ? threadChip(entry.threads)
          : issueChip(entry.summary);
        // A review weighs risk; a receive run counts what it did with the
        // feedback. Same slot, wider: "12 addressed · 3 deferred" is 24, plus a gap.
        const tail = mine
          ? receiveChip(entry.summary)
          : riskChip(entry.summary);
        const status = statusCell(key, entry, agentOf(entry));
        return (
          // only the title may shrink; without this a long row pulls the
          // columns of that one row out of alignment with its neighbours
          <Box key={key} flexShrink={0}>
            <Box flexShrink={0}>
              <Text color="cyan">{selected ? "▸ " : "  "}</Text>
              <Text dimColor>{String(index + 1).padStart(2)} </Text>
              <Text bold={selected}>
                {label({ key, entry }).padEnd(keyWidth)}
              </Text>
            </Box>
            {/* "changes-requested ◦" is 19, plus a gap */}
            <Box width={20} flexShrink={0}>
              <Text color={status.color} wrap="truncate-end">
                {status.text}
              </Text>
            </Box>
            {/* fixed widths, so an entry with no summary leaves a gap rather
                than shifting every other row's columns out of line */}
            {/* "12 unresolved" is 13 wide; anything narrower collides with
                the risk chip */}
            <Box width={14} flexShrink={0}>
              <Text color={chip?.color} wrap="truncate-end">
                {chip?.text ?? ""}
              </Text>
            </Box>
            <Box width={mine ? 26 : 5} flexShrink={0}>
              <Text color={tail?.color} wrap="truncate-end">
                {tail?.text ?? ""}
              </Text>
            </Box>
            {/* "⊘ 999" is 5 wide; the sixth column is the gap before the
                flags, which have none of their own on the left */}
            {anyDenials ? (
              <Box width={6} flexShrink={0}>
                <Text
                  color={denialChip(entry.denials)?.color}
                  wrap="truncate-end"
                >
                  {denialChip(entry.denials)?.text ?? ""}
                </Text>
              </Box>
            ) : null}
            {flags ? (
              <Box flexShrink={0}>
                <Text color="gray">{flags} </Text>
              </Box>
            ) : null}
            <Box flexGrow={1} flexShrink={1} minWidth={0}>
              <Text dimColor={!selected} wrap="truncate-end">
                {entry.title ?? ""}
              </Text>
            </Box>
          </Box>
        );
      })}
    </Box>
  );
}
