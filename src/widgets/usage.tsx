import { Action, ActionPanel, Cache, Icon, Widget, environment } from "@raycast/api";
import { useEffect, useRef, useState } from "react";
import { ClaudeError } from "../lib/claude-cli";
import { Severity, Usage, UsageWindow, readUsage } from "../lib/usage";

// Raycast runs the widget each time it is shown: a reading this recent is reused instead of asking again.
const FRESH_MS = 60_000;
const USAGE_URL = "https://claude.ai/settings/usage";

const cache = new Cache();
const CACHE_KEY = "usage";

function cachedUsage(): Usage | undefined {
  const json = cache.get(CACHE_KEY);
  return json ? JSON.parse(json) : undefined;
}

// Kept short so it fits beside the ring on a third-width card.
function timeLeft(resetsAt: number): string {
  const minutes = Math.max(0, Math.ceil((resetsAt - Date.now()) / 60_000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return minutes % 60 ? `${hours}h ${minutes % 60}m` : `${hours}h`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

const formatTime = (time: number) =>
  new Date(time).toLocaleString("en-GB", { weekday: "short", hour: "2-digit", minute: "2-digit" });

// As in the Claude app's usage rings: the server's alert level, or else its thresholds, and its accent, warning and
// danger fills.
const COLORS: Record<Severity, string> = { normal: "#257de0", warning: "#fbb315", critical: "#dc3c3d" };

function usageColor({ severity, percent }: UsageWindow): string {
  return COLORS[severity ?? (percent >= 90 ? "critical" : percent >= 75 ? "warning" : "normal")];
}

function emptyState(error: unknown): { title: string; subtitle?: string } {
  if (error instanceof ClaudeError && error.kind === "not-found") {
    return { title: "Claude Code not found", subtitle: "brew install --cask claude-code" };
  }
  if (error instanceof ClaudeError && error.kind === "auth") {
    return { title: "Sign in to Claude Code", subtitle: "Run “claude auth login” in Terminal" };
  }
  return { title: "Usage unavailable", subtitle: error instanceof Error ? error.message : undefined };
}

export default function UsageWidget() {
  const [usage, setUsage] = useState(cachedUsage);
  const [error, setError] = useState<unknown>();
  const [isLoading, setIsLoading] = useState(true);
  // A click during a refresh would start a second Claude Code for the same answer.
  const reading = useRef(false);

  async function refresh() {
    if (reading.current) return;
    reading.current = true;
    setIsLoading(true);
    try {
      const latest = await readUsage(environment.supportPath);
      cache.set(CACHE_KEY, JSON.stringify(latest));
      setUsage(latest);
      setError(undefined);
    } catch (error) {
      setError(error);
    } finally {
      reading.current = false;
      setIsLoading(false);
    }
  }

  useEffect(() => {
    if (usage && Date.now() - usage.readAt < FRESH_MS) setIsLoading(false);
    else refresh();
  }, []);

  const signedOut = error instanceof ClaudeError && error.kind === "auth";
  // Faded: the last reading after a failed refresh, or an old one while it refreshes.
  const isStale = Boolean(error) || (isLoading && usage !== undefined && Date.now() - usage.readAt > FRESH_MS);
  // After a failed refresh the last reading stays, faded, except for windows that have reset since.
  const windows = signedOut
    ? []
    : (usage?.windows ?? []).filter((w) => !error || !w.resetsAt || w.resetsAt > Date.now());

  const tooltip = ({ name, resetsAt }: UsageWindow) =>
    [`${name} limit`, resetsAt && `resets ${formatTime(resetsAt)}`, usage && `updated ${formatTime(usage.readAt)}`]
      .filter(Boolean)
      .join(" · ");

  return (
    <Widget.Gauges
      isLoading={isLoading}
      actions={
        <ActionPanel>
          {signedOut && <Action.CopyToClipboard title="Copy Sign-In Command" content="claude auth login" />}
          <Action title="Refresh" icon={Icon.ArrowClockwise} onAction={refresh} />
          <Action.OpenInBrowser title="Open Usage Settings" url={USAGE_URL} />
        </ActionPanel>
      }
    >
      {windows.map((window) => (
        <Widget.Gauges.Item
          key={window.id}
          id={window.id}
          // Beside the ring: "57% · 5h", then "↻ 2h 31m" before the reset.
          title={window.resetsAt ? `↻ ${timeLeft(window.resetsAt)}` : "Not started"}
          fraction={Math.min(window.percent / 100, 1)}
          value={`${Math.floor(window.percent)}% · ${window.shortName}`}
          color={usageColor(window)}
          isStale={isStale}
          tooltip={tooltip(window)}
        />
      ))}
      <Widget.EmptyState {...emptyState(error)} />
    </Widget.Gauges>
  );
}
