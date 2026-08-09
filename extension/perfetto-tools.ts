/**
 * Perf Harness extension for Pi.
 *
 * Exposes browser-embedded Perfetto UI control as LLM-callable tools.
 * All tools talk to the local Perf Harness server over its command queue.
 */

import type { AgentToolResult, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { keyHint } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type, type Static } from "typebox";

const HARNESS_URL = process.env.PERF_HARNESS_URL ?? "http://127.0.0.1:8033";
const POLL_MS = 800;
const TOTAL_TIMEOUT_MS = 90_000;
const RESULT_TRUNCATE = 4000;

// ---------------------------------------------------------------------------
// Receipt / response helpers
// ---------------------------------------------------------------------------

function textResult(text: string, details: Record<string, unknown> = {}): AgentToolResult<Record<string, unknown>> {
	return { content: [{ type: "text", text }], details };
}

function errorText(message: string, extra: Record<string, unknown> = {}): AgentToolResult<Record<string, unknown>> {
	return textResult(message, { ok: false, ...extra });
}

function truncateJson(value: unknown): string {
	const raw = typeof value === "string" ? value : JSON.stringify(value, null, 2);
	if (raw.length <= RESULT_TRUNCATE) return raw;
	const head = raw.slice(0, RESULT_TRUNCATE);
	return `${head}\n...[truncated; total ${raw.length} chars]`;
}

function formatReceipt(receipt: Record<string, unknown> | undefined): string {
	if (!receipt || typeof receipt !== "object") {
		return "receipt missing";
	}
	const lines: string[] = [];
	lines.push(`action: ${receipt.action ?? "?"}`);
	lines.push(`ok: ${receipt.ok ?? "?"}`);
	lines.push(`outcome: ${receipt.outcome ?? "?"}`);
	lines.push(`took_ms: ${receipt.took_ms ?? "?"}`);
	if (receipt.verified !== undefined) lines.push(`verified: ${receipt.verified}`);
	if (receipt.result !== undefined) {
		lines.push("result:");
		lines.push(truncateJson(receipt.result));
	}
	if (receipt.outcome === "unknown") {
		lines.push(
			"WARNING: outcome=unknown. DO NOT RETRY this action；先调用 perfetto_get_state 感知当前状态再决定。",
		);
	}
	if (receipt.retryable === true && receipt.recovery) {
		lines.push("retryable: true");
		lines.push(`recovery: ${receipt.recovery}`);
	}
	if (receipt.error) {
		lines.push(`error: ${receipt.error}`);
	}
	return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Server queue dispatch
// ---------------------------------------------------------------------------

async function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(signal.reason);
			return;
		}
		const t = setTimeout(resolve, ms);
		signal?.addEventListener("abort", () => {
			clearTimeout(t);
			reject(signal.reason);
		}, { once: true });
	});
}

async function fetchJson(
	url: string,
	options?: RequestInit,
	signal?: AbortSignal,
): Promise<{ ok: boolean; status: number; body: any }> {
	const res = await fetch(url, { ...options, signal });
	let body: any;
	const text = await res.text();
	if (text) {
		try {
			body = JSON.parse(text);
		} catch {
			body = text;
		}
	}
	return { ok: res.ok, status: res.status, body };
}

async function dispatch(
	action: string,
	params: Record<string, unknown>,
	{ signal }: { signal?: AbortSignal } = {},
): Promise<AgentToolResult<Record<string, unknown>>> {
	const request_id = crypto.randomUUID();

	try {
		// 1. Check server + controller readiness before enqueueing.
		const state = await fetchJson(`${HARNESS_URL}/api/state`, { method: "GET" }, signal);
		if (!state.ok) {
			return errorText(
				`Perf Harness server unreachable (${HARNESS_URL}, HTTP ${state.status}). ` +
					"Start the server and open the page before using Perfetto tools.",
				{ url: HARNESS_URL, httpStatus: state.status },
			);
		}
		if (state.body?.controller_online === false) {
			return errorText(
				`Perfetto controller offline. Open ${HARNESS_URL}/ in a browser before dispatching actions.`,
				{ controller_online: false, url: HARNESS_URL },
			);
		}

		// 2. Enqueue the action.
		const enqueue = await fetchJson(
			`${HARNESS_URL}/api/enqueue`,
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ request_id, action, params }),
			},
			signal,
		);
		if (!enqueue.ok) {
			if (enqueue.status === 409) {
				return errorText(`Duplicate request_id ${request_id}. This should not happen.`, {
					request_id,
					httpStatus: enqueue.status,
				});
			}
			return errorText(
				`Failed to enqueue action ${action} (HTTP ${enqueue.status}): ${JSON.stringify(enqueue.body)}`,
				{ request_id, httpStatus: enqueue.status, body: enqueue.body },
			);
		}

		// 3. Poll for result.
		const started = Date.now();
		while (true) {
			if (signal?.aborted) {
				return errorText("Operation cancelled by user.", { request_id, cancelled: true });
			}
			if (Date.now() - started > TOTAL_TIMEOUT_MS) {
				return errorText(
					`Timed out waiting for Perfetto action ${action} after ${TOTAL_TIMEOUT_MS}ms. ` +
						"The action may still be queued; call perfetto_get_state to check.",
					{ request_id, timedOut: true },
				);
			}

			const result = await fetchJson(
				`${HARNESS_URL}/api/result?request_id=${encodeURIComponent(request_id)}`,
				{ method: "GET" },
				signal,
			);
			if (result.ok && result.body?.status === "done") {
				const receipt = result.body.receipt as Record<string, unknown> | undefined;
				return textResult(formatReceipt(receipt), { request_id, receipt: receipt ?? null });
			}
			if (!result.ok && result.status !== 404) {
				return errorText(
					`Error polling result for ${action} (HTTP ${result.status}): ${JSON.stringify(result.body)}`,
					{ request_id, httpStatus: result.status, body: result.body },
				);
			}
			await sleep(POLL_MS, signal);
		}
	} catch (err: any) {
		if (err?.name === "AbortError" || signal?.aborted) {
			return errorText("Operation cancelled by user.", { request_id, cancelled: true });
		}
		const message = err?.message ?? String(err);
		if (message.includes("ECONNREFUSED") || message.includes("ENOTFOUND") || message.includes("ETIMEDOUT")) {
			return errorText(
				`Perf Harness server unreachable at ${HARNESS_URL}. Start the server before using Perfetto tools.`,
				{ request_id, error: message },
			);
		}
		return errorText(
			`Unexpected error dispatching ${action}: ${message}`,
			{ request_id, error: message },
		);
	}
}

// ---------------------------------------------------------------------------
// Collapsed result rendering（默认 3 行，Ctrl+O 展开）
// ---------------------------------------------------------------------------

const PREVIEW_LINES = 3;

// 工具结果在 pi TUI 里默认全部展开，query/get_state 的回执动辄几十行，刷屏严重。
// 折叠态只显示前 3 行（回执的 action/ok/outcome 恰好在头部），用户按 Ctrl+O
// （pi 的 app.tools.expand 全局开关）展开完整内容；错误结果始终完整展示。
function renderPerfettoResult(
  result: AgentToolResult<Record<string, unknown>>,
  { expanded, isPartial }: { expanded: boolean; isPartial: boolean },
  theme: { fg: (color: string, text: string) => string },
): Text {
  const text = result.content
    .filter((c) => c.type === "text")
    .map((c) => (c as { text?: string }).text ?? "")
    .join("\n");
  const details = (result.details ?? {}) as { ok?: boolean; receipt?: { ok?: boolean } | null };
  const isError = details.ok === false || details.receipt?.ok === false;
  const lines = text.split("\n");
  if (isPartial || expanded || isError || lines.length <= PREVIEW_LINES) {
    return new Text(theme.fg("toolOutput", text), 0, 0);
  }
  const preview = lines.slice(0, PREVIEW_LINES).join("\n");
  const hint = `… (${lines.length - PREVIEW_LINES} more lines, ${keyHint("app.tools.expand", "to expand")})`;
  return new Text(theme.fg("toolOutput", preview) + "\n" + theme.fg("muted", hint), 0, 0);
}

// 统一注入折叠渲染；单个工具如需自定义可用自己的 renderResult 覆盖。
function registerPerfettoTool(pi: ExtensionAPI, def: Parameters<ExtensionAPI["registerTool"]>[0]): void {
  pi.registerTool({ renderResult: renderPerfettoResult, ...def } as Parameters<ExtensionAPI["registerTool"]>[0]);
}

// ---------------------------------------------------------------------------
// Common schemas
// ---------------------------------------------------------------------------

const NsString = Type.String({ pattern: "^[0-9]+$", description: "Boottime timestamp in nanoseconds (decimal string)." });

const UriSchema = Type.String({ description: "Perfetto track URI, e.g. /process_scroll/123 or /thread_sched/456." });

const OptionalUris = Type.Optional(Type.Array(UriSchema, { description: "Optional track URIs to scope the range to." }));

// ---------------------------------------------------------------------------
// Tool descriptions
// ---------------------------------------------------------------------------

const TRACK_SEMANTICS =
	"All track identities are Perfetto UI URIs (e.g. /process_scroll/<upid>, /thread_sched/<utid>, /thread_state/<utid>). " +
	"Times are boottime nanoseconds passed as decimal strings. " +
	"Prefer: 1) call perfetto_get_state or perfetto_find_tracks to discover coordinates, " +
	"2) perform the action, 3) inspect receipt.verified to confirm.";

// ---------------------------------------------------------------------------
// Perception tools
// ---------------------------------------------------------------------------

function registerPerceptionTools(pi: ExtensionAPI) {
	registerPerfettoTool(pi, {
		name: "perfetto_get_state",
		label: "Perfetto: get state",
		description: `Return the current Perfetto UI state: trace name, time range, viewport, current selection, and a snapshot of every track (uri, name, tags, pinned). ${TRACK_SEMANTICS}`,
		parameters: Type.Object({}),
		async execute(_toolCallId, _params, signal) {
			return dispatch("get_state", {}, { signal });
		},
	});

	registerPerfettoTool(pi, {
		name: "perfetto_query",
		label: "Perfetto: query",
		description:
			`Read-only SQL against the trace processor. ${TRACK_SEMANTICS}\n` +
			"Examples:\n" +
			"- trace bounds: SELECT min(ts), max(ts+dur) FROM slice\n" +
			"- slices by thread: SELECT t.name, count(*), sum(s.dur)/1e6 AS ms FROM slice s JOIN thread_track tt ON s.track_id=tt.id JOIN thread t USING(utid) GROUP BY t.name ORDER BY ms DESC LIMIT 10\n" +
			"- long slices: SELECT name, ts, dur/1e6 AS ms FROM slice WHERE dur > 16_000_000 ORDER BY dur DESC LIMIT 20",
		parameters: Type.Object({
			sql: Type.String({ description: "Read-only SQL query." }),
			max_rows: Type.Optional(Type.Integer({ minimum: 1, maximum: 10_000, description: "Optional row limit." })),
		}),
		async execute(_toolCallId, params, signal) {
			return dispatch("query", { sql: params.sql, max_rows: params.max_rows }, { signal });
		},
	});

	registerPerfettoTool(pi, {
		name: "perfetto_find_tracks",
		label: "Perfetto: find tracks",
		description:
			`Translate data-side identities into candidate UI track URIs. ${TRACK_SEMANTICS} ` +
			"Provide one or more filters (utid, upid, cpu, name).",
		parameters: Type.Object({
			utid: Type.Optional(Type.Integer({ description: "Thread unique id (utid)." })),
			upid: Type.Optional(Type.Integer({ description: "Process unique id (upid)." })),
			cpu: Type.Optional(Type.Integer({ description: "CPU number." })),
			name: Type.Optional(Type.String({ description: "Track name substring." })),
		}),
		async execute(_toolCallId, params, signal) {
			const p: Record<string, unknown> = {};
			if (params.utid !== undefined) p.utid = params.utid;
			if (params.upid !== undefined) p.upid = params.upid;
			if (params.cpu !== undefined) p.cpu = params.cpu;
			if (params.name !== undefined) p.name = params.name;
			return dispatch("find_tracks", p, { signal });
		},
	});

	registerPerfettoTool(pi, {
		name: "perfetto_trace_bounds",
		label: "Perfetto: trace bounds",
		description: `Return the trace start/end timestamps in boottime nanoseconds. Use this to shift time origins. ${TRACK_SEMANTICS}`,
		parameters: Type.Object({}),
		async execute(_toolCallId, _params, signal) {
			return dispatch("trace_bounds", {}, { signal });
		},
	});
}

// ---------------------------------------------------------------------------
// Action tools
// ---------------------------------------------------------------------------

function registerActionTools(pi: ExtensionAPI) {
	registerPerfettoTool(pi, {
		name: "perfetto_pin_track",
		label: "Perfetto: pin track",
		description: `Pin a single track by URI. ${TRACK_SEMANTICS}`,
		parameters: Type.Object({ uri: UriSchema }),
		async execute(_toolCallId, params, signal) {
			return dispatch("pin_track", { uri: params.uri }, { signal });
		},
	});

	registerPerfettoTool(pi, {
		name: "perfetto_unpin_track",
		label: "Perfetto: unpin track",
		description: `Unpin a single track by URI. ${TRACK_SEMANTICS}`,
		parameters: Type.Object({ uri: UriSchema }),
		async execute(_toolCallId, params, signal) {
			return dispatch("unpin_track", { uri: params.uri }, { signal });
		},
	});

	registerPerfettoTool(pi, {
		name: "perfetto_pin_threads",
		label: "Perfetto: pin threads",
		description:
			`Pin one or more threads by utid and optionally select the first one. ${TRACK_SEMANTICS}`,
		parameters: Type.Object({
			utids: Type.Array(Type.Integer(), {
				minItems: 1,
				maxItems: 16,
				description: "Thread unique ids (1-16 items).",
			}),
			select_first: Type.Optional(Type.Boolean({ description: "Also select the first thread after pinning." })),
		}),
		async execute(_toolCallId, params, signal) {
			return dispatch("pin_threads", { utids: params.utids, select_first: params.select_first }, { signal });
		},
	});

	registerPerfettoTool(pi, {
		name: "perfetto_unpin_threads",
		label: "Perfetto: unpin threads",
		description: `Unpin threads by utid. ${TRACK_SEMANTICS}`,
		parameters: Type.Object({
			utids: Type.Array(Type.Integer(), {
				minItems: 1,
				maxItems: 16,
				description: "Thread unique ids (1-16 items).",
			}),
		}),
		async execute(_toolCallId, params, signal) {
			return dispatch("unpin_threads", { utids: params.utids }, { signal });
		},
	});

	registerPerfettoTool(pi, {
		name: "perfetto_select_track",
		label: "Perfetto: select track",
		description: `Select a track by URI, optionally scrolling it into view. ${TRACK_SEMANTICS}`,
		parameters: Type.Object({
			uri: UriSchema,
			scroll: Type.Optional(Type.Boolean({ description: "Scroll the track into view." })),
		}),
		async execute(_toolCallId, params, signal) {
			return dispatch("select_track", { uri: params.uri, scroll: params.scroll }, { signal });
		},
	});

	registerPerfettoTool(pi, {
		name: "perfetto_focus_thread",
		label: "Perfetto: focus thread",
		description: `Pin and select a thread by utid in one step. ${TRACK_SEMANTICS}`,
		parameters: Type.Object({
			utid: Type.Integer({ description: "Thread unique id." }),
		}),
		async execute(_toolCallId, params, signal) {
			return dispatch("focus_thread", { utid: params.utid }, { signal });
		},
	});

	registerPerfettoTool(pi, {
		name: "perfetto_highlight_thread",
		label: "Perfetto: highlight thread",
		description: `Pin and highlight a thread by utid in one step. ${TRACK_SEMANTICS}`,
		parameters: Type.Object({
			utid: Type.Integer({ description: "Thread unique id." }),
		}),
		async execute(_toolCallId, params, signal) {
			return dispatch("highlight_thread", { utid: params.utid }, { signal });
		},
	});

	registerPerfettoTool(pi, {
		name: "perfetto_select_range",
		label: "Perfetto: select range",
		description:
			`Select a time range [start_ns, end_ns] in boottime nanoseconds. Optionally restrict to track URIs. ${TRACK_SEMANTICS}`,
		parameters: Type.Object({
			start_ns: NsString,
			end_ns: NsString,
			uris: OptionalUris,
		}),
		async execute(_toolCallId, params, signal) {
			const p: Record<string, unknown> = { start_ns: params.start_ns, end_ns: params.end_ns };
			if (params.uris !== undefined) p.uris = params.uris;
			return dispatch("select_range", p, { signal });
		},
	});

	registerPerfettoTool(pi, {
		name: "perfetto_zoom_to_range",
		label: "Perfetto: zoom to range",
		description:
			`Select and zoom to a time range [start_ns, end_ns] in boottime nanoseconds. Optionally restrict to track URIs. ${TRACK_SEMANTICS}`,
		parameters: Type.Object({
			start_ns: NsString,
			end_ns: NsString,
			uris: OptionalUris,
		}),
		async execute(_toolCallId, params, signal) {
			const p: Record<string, unknown> = { start_ns: params.start_ns, end_ns: params.end_ns };
			if (params.uris !== undefined) p.uris = params.uris;
			return dispatch("zoom_to_range", p, { signal });
		},
	});

	registerPerfettoTool(pi, {
		name: "perfetto_restore_viewport",
		label: "Perfetto: restore viewport",
		description: `Restore the previous viewport. ${TRACK_SEMANTICS}`,
		parameters: Type.Object({}),
		async execute(_toolCallId, _params, signal) {
			return dispatch("restore_viewport", {}, { signal });
		},
	});

	registerPerfettoTool(pi, {
		name: "perfetto_clear_selection",
		label: "Perfetto: clear selection",
		description: `Clear the current selection. ${TRACK_SEMANTICS}`,
		parameters: Type.Object({}),
		async execute(_toolCallId, _params, signal) {
			return dispatch("clear_selection", {}, { signal });
		},
	});

	registerPerfettoTool(pi, {
		name: "perfetto_add_marker",
		label: "Perfetto: add marker",
		description: `Add a marker note at a boottime nanosecond timestamp. Returns note_id. ${TRACK_SEMANTICS}`,
		parameters: Type.Object({
			ts_ns: NsString,
			text: Type.Optional(Type.String({ description: "Marker text." })),
			color: Type.Optional(Type.String({ description: "Marker color (e.g. red, #ff0000)." })),
		}),
		async execute(_toolCallId, params, signal) {
			const p: Record<string, unknown> = { ts_ns: params.ts_ns };
			if (params.text !== undefined) p.text = params.text;
			if (params.color !== undefined) p.color = params.color;
			return dispatch("add_marker", p, { signal });
		},
	});

	registerPerfettoTool(pi, {
		name: "perfetto_remove_marker",
		label: "Perfetto: remove marker",
		description: `Remove a marker note by note_id. ${TRACK_SEMANTICS}`,
		parameters: Type.Object({
			note_id: Type.String({ description: "Note id returned by perfetto_add_marker." }),
		}),
		async execute(_toolCallId, params, signal) {
			return dispatch("remove_marker", { note_id: params.note_id }, { signal });
		},
	});
}

// ---------------------------------------------------------------------------
// Slash command + lifecycle
// ---------------------------------------------------------------------------

async function fetchState(): Promise<{ online: boolean; body?: any; error?: string }> {
	try {
		const res = await fetchJson(`${HARNESS_URL}/api/state`, { method: "GET" });
		return { online: res.ok, body: res.body };
	} catch (err: any) {
		return { online: false, error: err?.message ?? String(err) };
	}
}

function formatState(state: any): string {
	if (!state || typeof state !== "object") return "state unavailable";
	const parts = [
		`controller_online: ${state.controller_online ?? "?"}`,
		`last_poll_ms: ${state.last_poll_ms ?? "?"}`,
		`queued: ${state.queued ?? "?"}`,
		`dispatched: ${state.dispatched ?? "?"}`,
		`done: ${state.done ?? "?"}`,
	];
	return parts.join(", ");
}

async function updateStatus(ctx: ExtensionContext) {
	const { online, body, error } = await fetchState();
	if (online && body?.controller_online) {
		ctx.ui.setStatus("perfetto", `Perfetto: online`);
	} else {
		ctx.ui.setStatus("perfetto", `Perfetto: offline${error ? ` (${error})` : ""}`);
	}
}

function registerCommand(pi: ExtensionAPI) {
	pi.registerCommand("perfetto", {
		description: "Perfetto / Perf Harness commands: status, help",
		handler: async (args, ctx) => {
			const sub = args.trim();
			if (sub === "status" || sub === "state") {
				const { online, body, error } = await fetchState();
				if (!online) {
					ctx.ui.notify(`Perf Harness unreachable at ${HARNESS_URL}${error ? `: ${error}` : ""}`, "error");
					ctx.ui.setStatus("perfetto", "Perfetto: offline");
					return;
				}
				ctx.ui.notify(`${formatState(body)} | ${HARNESS_URL}/`, "info");
				await updateStatus(ctx);
				return;
			}
			ctx.ui.notify(
				"Usage: /perfetto status — show Perf Harness queue & controller state. " +
					"Open the UI at " +
					HARNESS_URL +
					"/",
				"info",
			);
		},
	});
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

export default function (pi: ExtensionAPI) {
	registerPerceptionTools(pi);
	registerActionTools(pi);
	registerCommand(pi);

	pi.on("session_start", async (_event, ctx) => {
		ctx.ui.setStatus("perfetto", "Perfetto: checking...");
		await updateStatus(ctx);
	});

	pi.on("session_shutdown", async () => {
		// No persistent resources to clean up; no timers were started.
	});
}
