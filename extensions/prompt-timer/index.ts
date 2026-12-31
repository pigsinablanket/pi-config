/**
 * Prompt Timer Extension - shows how long each prompt took.
 *
 * Ticks elapsed time in the footer status bar while a run is active, then
 * keeps the final duration until the next prompt starts. The measurement
 * spans the whole prompt (before_agent_start -> agent_settled), so retries,
 * compaction, and queued follow-ups are included. Aborted runs are labeled.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const TICK_MS = 250;

function formatDuration(ms: number): string {
    const totalSeconds = ms / 1000;
    if (totalSeconds < 60) {
        return `${totalSeconds.toFixed(1)}s`;
    }
    const totalMinutes = Math.floor(totalSeconds / 60);
    if (totalMinutes < 60) {
        const seconds = Math.floor(totalSeconds % 60);
        return `${totalMinutes}m ${String(seconds).padStart(2, "0")}s`;
    }
    const hours = Math.floor(totalMinutes / 60);
    return `${hours}h ${String(totalMinutes % 60).padStart(2, "0")}m`;
}

export default function (pi: ExtensionAPI) {
    let startTime: number | null = null;
    let tickTimer: ReturnType<typeof setInterval> | null = null;

    function stopTick() {
        if (tickTimer) {
            clearInterval(tickTimer);
            tickTimer = null;
        }
    }

    function render(ctx: ExtensionContext, ms: number, aborted: boolean) {
        const time = ctx.ui.theme.fg("accent", `⏱ ${formatDuration(ms)}`);
        ctx.ui.setStatus("prompt-timer", aborted ? `${time}${ctx.ui.theme.fg("dim", " (aborted)")}` : time);
    }

    pi.on("session_start", async (_event, ctx) => {
        startTime = null;
        stopTick();
        ctx.ui.setStatus("prompt-timer", "");
    });

    pi.on("session_shutdown", async () => {
        startTime = null;
        stopTick();
    });

    pi.on("before_agent_start", async (_event, ctx) => {
        if (!ctx.hasUI) return;
        stopTick();
        startTime = Date.now();
        render(ctx, 0, false);
        tickTimer = setInterval(() => {
            if (startTime === null) return;
            try {
                render(ctx, Date.now() - startTime, false);
            } catch {
                // ctx went stale after a session reload; stop touching it
                stopTick();
            }
        }, TICK_MS);
    });

    pi.on("agent_settled", async (event, ctx) => {
        if (startTime === null) return;
        const duration = Date.now() - startTime;
        startTime = null;
        stopTick();
        if (!ctx.hasUI) return;
        try {
            render(ctx, duration, event.aborted);
        } catch {
            // ctx went stale after a session reload; nothing to render
        }
    });
}