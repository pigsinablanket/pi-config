/**
 * Token Speed Extension - shows live tokens/second during streaming.
 *
 * Displays TPS in the footer status bar while the model is generating.
 * Token counts are estimated from delta text at ~4 characters per token.
 * Clears when idle.
 */

import type { ExtensionAPI, ExtensionContext } from "@mariozechner/pi-coding-agent";

type TokenSample = { time: number; tokens: number };

export default function (pi: ExtensionAPI) {
    let tokenSamples: TokenSample[] = [];
    let updateTimer: ReturnType<typeof setInterval> | null = null;
    let clearTimer: ReturnType<typeof setTimeout> | null = null;
    let currentCtx: ExtensionContext | null = null;

    function stopUpdateTimer() {
        if (updateTimer) {
            clearInterval(updateTimer);
            updateTimer = null;
        }
    }

    pi.on("session_start", async (_event, ctx) => {
        currentCtx = ctx;
        ctx.ui.setStatus("token-speed", "");
    });

    pi.on("session_shutdown", async () => {
        stopUpdateTimer();
        if (clearTimer) {
            clearTimeout(clearTimer);
            clearTimer = null;
        }
        currentCtx = null;
    });

    pi.on("message_start", async (event, ctx) => {
        if (event.message.role === "assistant") {
            tokenSamples = [];
            currentCtx = ctx;
            // Cancel any pending "clear final value" timer so it doesn't wipe
            // the status mid-stream of the next message.
            if (clearTimer) {
                clearTimeout(clearTimer);
                clearTimer = null;
            }
            // Start periodic updates
            stopUpdateTimer();
            updateTimer = setInterval(() => {
                if (!currentCtx || tokenSamples.length < 2) return;
                try {
                    updateStatus(currentCtx, tokenSamples);
                } catch {
                    // ctx went stale after a session reload; stop touching it
                    stopUpdateTimer();
                }
            }, 500);
        }
    });

    pi.on("message_update", async (event, ctx) => {
        const streamEvent = event.assistantMessageEvent;
        if (
            streamEvent.type === "text_delta" ||
            streamEvent.type === "thinking_delta" ||
            streamEvent.type === "toolcall_delta"
        ) {
            tokenSamples.push({ time: Date.now(), tokens: streamEvent.delta.length / 4 });
        }
        currentCtx = ctx;
    });

    pi.on("message_end", async (event, ctx) => {
        if (event.message.role === "assistant") {
            // Stop periodic updates
            stopUpdateTimer();
            // Show final TPS
            if (tokenSamples.length >= 2) {
                updateStatus(ctx, tokenSamples);
            }
            // Clear after delay so final value is visible
            if (clearTimer) clearTimeout(clearTimer);
            clearTimer = setTimeout(() => {
                clearTimer = null;
                if (!currentCtx) return;
                try {
                    currentCtx.ui.setStatus("token-speed", "");
                } catch {
                    // ctx went stale after a session reload; nothing to clear
                    currentCtx = null;
                }
            }, 4000);
        }
    });

    function updateStatus(ctx: ExtensionContext, samples: TokenSample[]) {
        if (samples.length < 2) return;

        const now = Date.now();
        // Use last 3 seconds of samples for a rolling TPS
        const windowMs = 3000;
        const recent = samples.filter((s) => now - s.time <= windowMs);
        if (recent.length < 2) return;

        const tokens = recent.reduce((sum, s) => sum + s.tokens, 0);
        const elapsed = (now - recent[0].time) / 1000;
        if (elapsed <= 0) return;
        const tps = Math.round(tokens / elapsed);

        const theme = ctx.ui.theme;
        ctx.ui.setStatus("token-speed", theme.fg("accent", `⚡ ${tps} tok/s`));
    }
}