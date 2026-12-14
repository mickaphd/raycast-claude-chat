import { spawn } from "child_process";
import { ClaudeError, buildEnv, findClaude } from "./claude-cli";

// Raycast stops a widget refresh after 30 seconds.
const TIMEOUT_MS = 20_000;

export interface UsageWindow {
  id: string;
  name: string;
  // Shown beside the reading, so short enough for a third-width card.
  shortName: string;
  percent: number;
  // The alert level the server gives the window, which the Claude app shows; missing if it gave none.
  severity?: Severity;
  // Milliseconds since the epoch; missing when the window hasn't started.
  resetsAt?: number;
}

export interface Usage {
  windows: UsageWindow[];
  readAt: number;
}

export type Severity = "normal" | "warning" | "critical";

interface Limit {
  utilization: number | null;
  resets_at: string | null;
}

// The parts of Claude Code's answer to `get_usage` that the widget uses.
interface UsageResponse {
  rate_limits_available: boolean;
  rate_limits: {
    five_hour?: Limit | null;
    seven_day?: Limit | null;
    model_scoped?: (Limit & { display_name: string })[];
    // Undocumented: the server's list of limits, whose severity the Claude app uses.
    limits?: { kind: string; severity?: string }[];
  } | null;
}

const SEVERITIES = new Set(["normal", "warning", "critical"]);

function toWindow(id: string, name: string, shortName: string, limit?: Limit | null, severity?: string): UsageWindow[] {
  if (typeof limit?.utilization !== "number") return [];
  return [
    {
      id,
      name,
      shortName,
      percent: limit.utilization,
      severity: severity && SEVERITIES.has(severity) ? (severity as Severity) : undefined,
      resetsAt: limit.resets_at ? Date.parse(limit.resets_at) : undefined,
    },
  ];
}

function parseUsage({ rate_limits_available: available, rate_limits: limits }: UsageResponse): Usage {
  if (!available) throw new ClaudeError("Claude Code is not signed in to a Claude plan", "auth");
  const severity = (kind: string) => limits?.limits?.find((limit) => limit.kind === kind)?.severity;
  const windows = [
    ...toWindow("five_hour", "5-hour", "5h", limits?.five_hour, severity("session")),
    ...toWindow("seven_day", "Weekly", "7d", limits?.seven_day, severity("weekly_all")),
    ...(limits?.model_scoped ?? []).flatMap((limit) =>
      toWindow(`model:${limit.display_name}`, `Weekly ${limit.display_name}`, `7d ${limit.display_name}`, limit),
    ),
  ];
  if (windows.length === 0) throw new ClaudeError("Claude returned no usage data", "other");
  return { windows, readAt: Date.now() };
}

// Asks the CLI for the data behind its /usage screen. No message is sent to a model, so it costs no quota. It needs the
// CLI's own login (`claude auth login`): `claude setup-token` tokens aren't allowed to read the plan's usage.
export function readUsage(cwd: string): Promise<Usage> {
  return new Promise((resolve, reject) => {
    const claudePath = findClaude();
    const args = ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose"];
    args.push("--tools", "", "--no-session-persistence", "--setting-sources", "", "--strict-mcp-config");
    const env = buildEnv(claudePath);
    // Turning off all nonessential traffic would also turn off the usage read: turn off only what reports to Anthropic
    // or checks for updates.
    delete env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC;
    Object.assign(env, { DISABLE_TELEMETRY: "1", DISABLE_ERROR_REPORTING: "1", DISABLE_AUTOUPDATER: "1" });
    const child = spawn(claudePath, args, { cwd, env, timeout: TIMEOUT_MS });

    let buffer = "";
    let stderr = "";

    const handleLine = (line: string) => {
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        return; // Blank or non-JSON lines (warnings).
      }
      if (event.type !== "control_response") return;
      try {
        if (event.response.subtype !== "success") throw new ClaudeError(String(event.response.error), "other");
        resolve(parseUsage(event.response.response));
      } catch (error) {
        reject(error);
      }
      child.kill();
    };

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      const lines = (buffer + chunk).split("\n");
      buffer = lines.pop() ?? "";
      lines.forEach(handleLine);
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => (stderr += chunk));
    child.on("error", reject);
    // Does nothing once the answer has been handled.
    child.on("close", () => reject(new ClaudeError(stderr.trim() || "Claude Code didn't answer", "other")));
    child.stdin.on("error", () => {}); // The CLI may exit before reading stdin; "close" reports why.
    // stdin stays open: closing it would end the session, possibly before the answer.
    child.stdin.write(
      JSON.stringify({
        type: "control_request",
        request_id: "usage",
        request: { subtype: "get_usage", skip_behaviors: true },
      }) + "\n",
    );
  });
}
