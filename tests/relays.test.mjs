import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const agentId = "ag_0123456789abcdef";
const providerId = "prv_0123456789abcdef";
const model = "openrouter/test-model";
const turnId = "turn_0123456789abcdef";
const origin = "http://localhost:5173";
/** Turn work the relays send upstream. */
const requests = [];
/** Agent lookups and creations, kept apart so Turn assertions stay exact. */
const agentRequests = [];
const agents = new Map();
const sessionOwners = new Map();
const disconnected = new Set();
const functionCalls = new Map();
/** Stored messages per Session, as `/messages` serves them. */
const transcripts = new Map();
/** Takes a steer receipt for each Session whose Turn is streaming and steerable. */
const liveTurns = new Map();
/** Small enough that a short transcript spans several pages. */
const historyPageSize = 2;
let sequence = 0;
let upstream;
let upstreamUrl;
let browser;
const children = [];

const agentOf = (user) => `ag_${user.replace("-", "").padEnd(16, "0")}`;
const agentA = agentOf("user-a");
const agentB = agentOf("user-b");

function agentRecord(user, body) {
	const now = new Date().toISOString();
	return {
		id: agentOf(user),
		tenantId: "ten_0123456789abcdef",
		name: body.name,
		model: body.model,
		thinkingLevel: null,
		providerId: body.providerId,
		workspaceId: `ws_${user.replace("-", "").padEnd(16, "0")}`,
		autoCompaction: true,
		compactionReserveTokens: 16384,
		memoryInjectionEnabled: false,
		autoApprovalModel: null,
		tools: [],
		instructions: "",
		userId: user,
		metadata: {},
		mcpConnectionIds: [],
		approvalInChat: { default: "full", overrides: [] },
		approvalInTasks: { default: "full", overrides: [] },
		avatarUrl: null,
		createdAt: now,
		updatedAt: now,
		status: "active",
	};
}

function notFound(response) {
	response.writeHead(404, {
		"content-type": "application/json",
		"x-request-id": "fixture-not-found",
	});
	response.end(
		JSON.stringify({ error: { code: "not_found", message: "Not found." } }),
	);
}

const storedMessage = (item) => ({
	branchable: true,
	id: item.id,
	role: item.role,
	parts: item.parts,
});

function store(sessionId, ...messages) {
	transcripts.set(sessionId, [
		...(transcripts.get(sessionId) ?? []),
		...messages.map(storedMessage),
	]);
}

function conflict(response) {
	response.writeHead(409, {
		"content-type": "application/json",
		"x-request-id": "fixture-conflict",
	});
	response.end(
		JSON.stringify({
			error: {
				code: "steer_not_available",
				message: "No Turn is running to steer.",
			},
		}),
	);
}

const message = (text = "Hello") => ({
	id: `user-${++sequence}`,
	role: "user",
	parts: [{ type: "text", text }],
});

async function freePort() {
	const server = createServer();
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const port = server.address().port;
	await new Promise((resolve) => server.close(resolve));
	return port;
}

const coverage = process.env.EXAMPLES_COVERAGE_DIR
	? {
			NODE_V8_COVERAGE: join(process.env.EXAMPLES_COVERAGE_DIR, "node/raw"),
			NODE_OPTIONS: `--import=${resolve("tests/coverage/flush.mjs")}`,
			COVERAGE_FILE: join(
				process.env.EXAMPLES_COVERAGE_DIR,
				"python/raw/.coverage",
			),
			COVERAGE_PROCESS_START: resolve("tests/coverage/python.coveragerc"),
		}
	: {};

function start(directory, args, env) {
	const child = spawn("npm", args, {
		cwd: resolve(directory),
		detached: true,
		env: {
			...process.env,
			NODE_ENV: "development",
			...env,
			...coverage,
			CI: "1",
		},
		stdio: ["ignore", "pipe", "pipe"],
	});
	let output = "";
	child.stdout.on("data", (chunk) => {
		output += chunk;
	});
	child.stderr.on("data", (chunk) => {
		output += chunk;
	});
	children.push(child);
	return { child, output: () => output };
}

async function stop({ child }) {
	if (child.exitCode !== null || child.signalCode !== null) return;
	const exited = once(child, "exit");
	try {
		process.kill(-child.pid, "SIGTERM");
	} catch {}
	// Wait for the whole group to exit so Node writes NODE_V8_COVERAGE output.
	for (let attempt = 0; attempt < 100; attempt++) {
		try {
			process.kill(-child.pid, 0);
		} catch {
			return;
		}
		await delay(50);
	}
	try {
		process.kill(-child.pid, "SIGKILL");
	} catch (error) {
		if (error.code !== "ESRCH" && error.code !== "EPERM") throw error;
	}
	await Promise.race([exited, delay(5000)]);
}

async function ready(url, process) {
	for (let attempt = 0; attempt < 240; attempt++) {
		if (process.child.exitCode !== null) throw new Error(process.output());
		try {
			await fetch(url, { signal: AbortSignal.timeout(1000) });
			return;
		} catch {
			await delay(250);
		}
	}
	throw new Error(`Server did not start at ${url}\n${process.output()}`);
}

beforeAll(async () => {
	upstream = createServer(async (request, response) => {
		let raw = "";
		for await (const chunk of request) raw += chunk;
		const body = raw ? JSON.parse(raw) : undefined;
		const user = request.headers["x-ba-user-id"];
		const call = {
			path: request.url,
			body,
			authorization: request.headers.authorization,
			user,
		};
		if (request.url.split("?")[0] === "/v1/agents") {
			agentRequests.push({ ...call, method: request.method });
			response.setHeader("content-type", "application/json");
			if (request.method === "POST") {
				agents.set(user, agentRecord(user, body));
				response.writeHead(201);
				response.end(JSON.stringify(agents.get(user)));
				return;
			}
			response.end(
				JSON.stringify({
					data: agents.has(user) ? [agents.get(user)] : [],
					nextCursor: null,
				}),
			);
			return;
		}
		requests.push(call);
		const functionRoute = request.url.match(
			/\/function-calls\/(fc_[A-Za-z0-9]{16})\/(claim|result)$/,
		);
		if (functionRoute) {
			const call = functionCalls.get(functionRoute[1]);
			response.setHeader("content-type", "application/json");
			if (
				!call ||
				(call.claimRequestId && call.claimRequestId !== body.claimRequestId)
			) {
				response.writeHead(409);
				response.end(
					JSON.stringify({
						error: {
							code: "function_call_conflict",
							message: "Call is unavailable.",
						},
					}),
				);
				return;
			}
			if (functionRoute[2] === "claim") {
				call.claimRequestId = body.claimRequestId;
				response.end(JSON.stringify({ claimed: true }));
				return;
			}
			if (!call.claimRequestId) {
				response.writeHead(409);
				response.end(
					JSON.stringify({
						error: {
							code: "function_call_conflict",
							message: "Claim required.",
						},
					}),
				);
				return;
			}
			response.end(JSON.stringify({ accepted: true }));
			call.finish(body.outcome);
			return;
		}
		const chatRoute =
			/^\/v1\/turns\/agents\/ag_[A-Za-z0-9]{16}\/sessions(?:\/ss_[A-Za-z0-9]{16})?$/.test(
				request.url,
			);
		const continuationRoute =
			/^\/v1\/turns\/agents\/ag_[A-Za-z0-9]{16}\/sessions\/ss_[A-Za-z0-9]{16}\/tool-approvals\/continue$/.test(
				request.url,
			);
		const generationRoute =
			/^\/v1\/turns\/agents\/ag_[A-Za-z0-9]{16}\/generation$/.test(request.url);
		const sessionPath =
			/^\/v1\/agents\/ag_[A-Za-z0-9]{16}\/sessions\/ss_[A-Za-z0-9]{16}\/(messages|inputs)$/.exec(
				request.url.split("?")[0],
			)?.[1];
		const messagesRoute =
			sessionPath === "messages" && request.method === "GET";
		const inputsRoute = sessionPath === "inputs" && request.method === "POST";
		if (
			(!chatRoute &&
				!generationRoute &&
				!continuationRoute &&
				!messagesRoute &&
				!inputsRoute) ||
			(chatRoute &&
				("message" in body ||
					!Array.isArray(body.messages) ||
					body.messages.length !== 1 ||
					body.messages.some(
						(item) =>
							item.role !== "user" || !item.id || !Array.isArray(item.parts),
					) ||
					Object.keys(body).some(
						(key) =>
							![
								"messages",
								"trigger",
								"messageId",
								"metadata",
								"functions",
							].includes(key),
					)))
		) {
			response.writeHead(400, { "content-type": "application/json" });
			response.end(
				JSON.stringify({
					error: {
						code: "validation_failed",
						message: "Unexpected upstream contract.",
					},
				}),
			);
			return;
		}
		const routeAgent = request.url.match(
			/^\/v1\/(?:turns\/)?agents\/([^/?]+)/,
		)?.[1];
		const routeSession = request.url.match(
			/\/sessions\/(ss_[A-Za-z0-9]{16})/,
		)?.[1];
		if (
			routeAgent !== (user ? agents.get(user)?.id : agentId) ||
			(routeSession && sessionOwners.get(routeSession) !== user)
		) {
			notFound(response);
			return;
		}
		if (messagesRoute) {
			const query = new URL(request.url, upstreamUrl).searchParams;
			const cursor = query.get("cursor");
			if (
				query.get("limit") !== "200" ||
				[...query.keys()].some((key) => !["limit", "cursor"].includes(key)) ||
				(cursor !== null && !/^\d+$/.test(cursor))
			) {
				response.writeHead(400, { "content-type": "application/json" });
				response.end(
					JSON.stringify({
						error: {
							code: "validation_failed",
							message: "Unexpected upstream contract.",
						},
					}),
				);
				return;
			}
			const stored = transcripts.get(routeSession) ?? [];
			const end = cursor === null ? stored.length : Number(cursor);
			const start = Math.max(0, end - historyPageSize);
			response.writeHead(200, { "content-type": "application/json" });
			response.end(
				JSON.stringify({
					data: stored.slice(start, end),
					nextCursor: start > 0 ? String(start) : null,
					latestCursor: stored.length ? String(stored.length) : null,
				}),
			);
			return;
		}
		if (inputsRoute) {
			const steered = body.message;
			if (
				Object.keys(body).sort().join() !== "message,requestId" ||
				steered?.role !== "user" ||
				!steered.id ||
				!Array.isArray(steered.parts)
			) {
				response.writeHead(400, { "content-type": "application/json" });
				response.end(
					JSON.stringify({
						error: {
							code: "validation_failed",
							message: "Unexpected upstream contract.",
						},
					}),
				);
				return;
			}
			const take = liveTurns.get(routeSession);
			if (!take) {
				conflict(response);
				return;
			}
			const now = new Date().toISOString();
			const receipt = {
				requestId: body.requestId,
				sequence: 1,
				message: steered,
				state: "accepted",
				turnId,
				createdAt: now,
				updatedAt: now,
				reason: null,
			};
			response.writeHead(202, { "content-type": "application/json" });
			response.end(
				JSON.stringify({
					input: receipt,
					activity: { state: "running", turnId },
				}),
			);
			take(receipt);
			return;
		}
		if (continuationRoute) {
			if (
				!Array.isArray(body.decisions) ||
				!body.decisions.length ||
				Object.keys(body).some(
					(key) => !["decisions", "functions"].includes(key),
				)
			) {
				response.writeHead(400, { "content-type": "application/json" });
				response.end(
					JSON.stringify({
						error: {
							code: "validation_failed",
							message: "Invalid continuation.",
						},
					}),
				);
				return;
			}
			if (body.decisions[0].approvalId === "settled") {
				response.writeHead(409, { "content-type": "application/json" });
				response.end(
					JSON.stringify({
						error: {
							code: "tool_approval_continuation_settled",
							message: "Round already settled.",
						},
					}),
				);
				return;
			}
		}
		const prompt = body.prompt ?? body.messages?.[0]?.parts[0]?.text;
		if (prompt === "fail") {
			response.writeHead(422, {
				"content-type": "application/json",
				"x-request-id": "fixture-error",
			});
			response.end(
				JSON.stringify({
					error: {
						code: "invalid_request",
						message: "Fixture rejected input.",
					},
				}),
			);
			return;
		}
		if (prompt === "slow") {
			const slowSession = `ss_${String(++sequence).padStart(16, "0")}`;
			sessionOwners.set(slowSession, user);
			response.writeHead(200, {
				"content-type": "text/event-stream",
				"x-vercel-ai-ui-message-stream": "v1",
				"x-ba-turn-id": turnId,
				location: `/v1/agents/${routeAgent}/sessions/${slowSession}`,
			});
			response.write('data: {"type":"start","messageId":"slow-assistant"}\n\n');
			const heartbeat = setInterval(
				() => response.write(": heartbeat\n\n"),
				50,
			);
			const timer = setTimeout(() => response.end("data: [DONE]\n\n"), 30000);
			response.on("close", () => {
				clearInterval(heartbeat);
				clearTimeout(timer);
				disconnected.add(body.messages[0].id);
			});
			return;
		}
		if (prompt === "steerable") {
			const steerSession =
				routeSession ?? `ss_${String(++sequence).padStart(16, "0")}`;
			sessionOwners.set(steerSession, user);
			const assistantId = `assistant-${++sequence}`;
			response.writeHead(200, {
				"content-type": "text/event-stream",
				"x-vercel-ai-ui-message-stream": "v1",
				"x-ba-turn-id": turnId,
				location: `/v1/agents/${routeAgent}/sessions/${steerSession}`,
			});
			const send = (event) =>
				response.write(`data: ${JSON.stringify(event)}\n\n`);
			send({ type: "start", messageId: assistantId });
			const heartbeat = setInterval(
				() => response.write(": heartbeat\n\n"),
				50,
			);
			const timer = setTimeout(() => response.end("data: [DONE]\n\n"), 30000);
			liveTurns.set(steerSession, (receipt) => {
				liveTurns.delete(steerSession);
				send({
					type: "data-ba-steer-consumed",
					transient: true,
					data: {
						requestId: receipt.requestId,
						turnId,
						sequence: receipt.sequence,
						message: receipt.message,
					},
				});
				send({ type: "text-start", id: "steered" });
				send({ type: "text-delta", id: "steered", delta: "Reply after steer" });
				send({ type: "text-end", id: "steered" });
				send({ type: "finish", finishReason: "stop" });
				store(steerSession, body.messages[0], receipt.message, {
					id: assistantId,
					role: "assistant",
					parts: [{ type: "text", text: "Reply after steer" }],
				});
				response.end("data: [DONE]\n\n");
			});
			response.on("close", () => {
				clearInterval(heartbeat);
				clearTimeout(timer);
				liveTurns.delete(steerSession);
			});
			return;
		}
		if (prompt === "unlocated") {
			response.writeHead(200, {
				"content-type": "text/event-stream",
				"x-vercel-ai-ui-message-stream": "v1",
				"x-ba-turn-id": turnId,
			});
			response.end(
				'data: {"type":"start","messageId":"x"}\n\ndata: [DONE]\n\n',
			);
			return;
		}
		if (request.url.endsWith("/generation")) {
			response.writeHead(
				200,
				prompt === "anonymous"
					? { "content-type": "text/plain" }
					: {
							"content-type": "text/plain",
							"x-request-id": "fixture-completion",
						},
			);
			response.end(
				body.output.type === "object"
					? JSON.stringify({
							category: prompt.includes("invalid-output")
								? "invalid"
								: "billing",
							summary: "Duplicate charge",
							urgent: true,
						})
					: "Completion from BA",
			);
			return;
		}
		const sessionId =
			routeSession ?? `ss_${String(++sequence).padStart(16, "0")}`;
		sessionOwners.set(sessionId, user);
		response.writeHead(200, {
			"content-type": "text/event-stream",
			"x-vercel-ai-ui-message-stream": "v1",
			"x-request-id": "fixture-chat",
			"x-ba-turn-id": turnId,
			location: `/v1/agents/${routeAgent}/sessions/${sessionId}`,
		});
		if (
			["shipping quote", "shipping quote gb"].includes(prompt) ||
			(continuationRoute && body.functions?.shippingQuote)
		) {
			const country = prompt === "shipping quote gb" ? "GB" : "US";
			const id = `fc_${String(++sequence).padStart(16, "0")}`;
			const send = (event) =>
				response.write(`data: ${JSON.stringify(event)}\n\n`);
			const timer = setTimeout(() => response.destroy(), 5000);
			functionCalls.set(id, {
				finish(outcome) {
					send({
						type: "tool-output-available",
						toolCallId: id,
						output: outcome,
					});
					send({ type: "text-start", id: "quote" });
					send({
						type: "text-delta",
						id: "quote",
						delta: JSON.stringify(outcome),
					});
					send({ type: "text-end", id: "quote" });
					send({ type: "finish", finishReason: "stop" });
					response.end("data: [DONE]\n\n");
				},
			});
			response.on("close", () => {
				clearTimeout(timer);
				functionCalls.delete(id);
			});
			send({ type: "start", messageId: `assistant-${sequence}` });
			send({
				type: "data-ba-function-call",
				data: {
					id,
					name: "shippingQuote",
					input: { country },
					deadlineAt: new Date(Date.now() + 5000).toISOString(),
				},
				transient: true,
			});
			send({
				type: "tool-input-available",
				toolCallId: id,
				toolName: "shippingQuote",
				input: { country },
			});
			return;
		}
		const replyId = `assistant-${++sequence}`;
		if (!continuationRoute) {
			const stored = transcripts.get(sessionId) ?? [];
			if (body.trigger === "regenerate-message") {
				transcripts.set(
					sessionId,
					stored.slice(
						0,
						stored.findLastIndex((item) => item.role === "assistant"),
					),
				);
			} else {
				store(sessionId, body.messages[0]);
			}
			store(sessionId, {
				id: replyId,
				role: "assistant",
				parts: [{ type: "text", text: "Reply from BA" }],
			});
		}
		const events = [
			{ type: "start", messageId: replyId },
			{ type: "text-start", id: "text-1" },
			{ type: "text-delta", id: "text-1", delta: "Reply from BA" },
			{ type: "text-end", id: "text-1" },
			{ type: "finish", finishReason: "stop" },
		];
		response.end(
			events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("") +
				"data: [DONE]\n\n",
		);
	});
	upstream.listen(0, "127.0.0.1");
	await once(upstream, "listening");
	upstreamUrl = `http://127.0.0.1:${upstream.address().port}`;
	browser = await chromium.launch({ headless: true });
}, 120000);

afterAll(async () => {
	for (const child of children) await stop({ child });
	await browser?.close();
	if (upstream) {
		upstream.closeAllConnections();
		await new Promise((resolve) => upstream.close(resolve));
	}
});

const examples = [
	["nextjs-ai-sdk", "/api", false],
	["tanstack-start-ai-sdk", "/api", false],
	["vite-express-ai-sdk", "", false],
	["vite-fastapi-ai-sdk", "/api", true],
	["vite-hono-ai-sdk", "/api", true],
	["cloudflare-worker-relay", "", false],
];

for (const [directory, prefix, separateFrontend] of examples) {
	describe(directory, () => {
		let url;
		let processes = [];
		let env;
		let sessionId;
		let frontendUrl;
		const worker = directory === "cloudflare-worker-relay";

		function post(path, body, token = "Bearer demo-a") {
			const sent =
				path === "chat" && typeof body === "object"
					? { op: "chat", ...body }
					: body;
			return fetch(`${url}${prefix}/${path}`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					origin,
					...(token ? { authorization: token } : {}),
				},
				body: typeof sent === "string" ? sent : JSON.stringify(sent),
			});
		}

		beforeAll(async () => {
			agents.clear();
			agentRequests.length = 0;
			const port = await freePort();
			url = `http://127.0.0.1:${port}`;
			env = {
				PORT: String(port),
				BLAZING_AGENTS_API_KEY: "ba_test_server_only",
				BLAZING_AGENTS_BASE_URL: upstreamUrl,
				BLAZING_AGENTS_PROVIDER_ID: providerId,
				BLAZING_AGENTS_MODEL: model,
				APP_USER_A_TOKEN: "demo-a",
				APP_USER_B_TOKEN: "demo-b",
				ALLOWED_ORIGINS: origin,
				WRANGLER_SEND_METRICS: "false",
			};
			const server = start(
				directory,
				["run", directory === "vite-express-ai-sdk" ? "dev" : "start:test"],
				env,
			);
			processes.push(server);
			await ready(url, server);
			frontendUrl = url;
			if (separateFrontend) {
				const frontendPort = await freePort();
				frontendUrl = `http://127.0.0.1:${frontendPort}`;
				const frontend = start(
					directory,
					[
						"exec",
						"--",
						"vite",
						"--host",
						"127.0.0.1",
						"--port",
						String(frontendPort),
						"--strictPort",
					],
					env,
				);
				processes.push(frontend);
				await ready(frontendUrl, frontend);
			}
		}, 120000);

		afterAll(async () => {
			for (const process of processes) await stop(process);
			processes = [];
		});

		it("requires a bearer token on both endpoints", async () => {
			const before = requests.length;
			for (const token of [null, "Bearer wrong", "demo-a"]) {
				expect((await post("chat", { message: message() }, token)).status).toBe(
					401,
				);
				expect(
					(await post("completion", { prompt: "Hello" }, token)).status,
				).toBe(401);
			}
			expect(requests).toHaveLength(before);
			expect(agentRequests).toEqual([]);
		});

		it("gives each signed-in user their own Agent, created once", async () => {
			const before = requests.length;
			for (const token of ["Bearer demo-a", "Bearer demo-a", "Bearer demo-b"]) {
				const response = await post("completion", { prompt: "Hello" }, token);
				expect(response.status).toBe(200);
				await response.text();
			}
			const lookup = (user) => ({
				method: "GET",
				path: "/v1/agents?limit=1",
				user,
			});
			const creation = (user) => ({
				method: "POST",
				path: "/v1/agents",
				user,
				body: { name: "Chat assistant", providerId, model },
			});
			expect(agentRequests).toMatchObject([
				lookup("user-a"),
				creation("user-a"),
				lookup("user-a"),
				lookup("user-b"),
				creation("user-b"),
			]);
			for (const call of agentRequests)
				expect(call.authorization).toBe("Bearer ba_test_server_only");
			expect(
				requests.slice(before).map(({ path, user }) => ({ path, user })),
			).toEqual([
				{ path: `/v1/turns/agents/${agentA}/generation`, user: "user-a" },
				{ path: `/v1/turns/agents/${agentA}/generation`, user: "user-a" },
				{ path: `/v1/turns/agents/${agentB}/generation`, user: "user-b" },
			]);
		});

		it("rejects malformed input before calling BA", async () => {
			const before = requests.length;
			for (const body of ["{", {}, { message: message(), sessionId: "bad" }]) {
				expect((await post("chat", body)).status).toBe(400);
			}
			expect((await post("completion", { prompt: " " })).status).toBe(400);
			expect(requests).toHaveLength(before);
		});

		it("streams a chat as the authenticated user, ignoring browser-sent identity", async () => {
			const sentMessage = message();
			const response = await post("chat", {
				message: sentMessage,
				userId: "attacker",
				agentId: "attacker",
			});
			expect(response.status).toBe(200);
			expect(response.headers.get("x-vercel-ai-ui-message-stream")).toBe("v1");
			expect(response.headers.get("x-request-id")).toBe("fixture-chat");
			sessionId = response.headers.get("location")?.split("/").at(-1);
			expect(sessionId).toMatch(/^ss_[A-Za-z0-9]{16}$/);
			expect(await response.text()).toContain("Reply from BA");
			expect(requests.at(-1)).toMatchObject({
				path: `/v1/turns/agents/${agentA}/sessions`,
				authorization: "Bearer ba_test_server_only",
				user: "user-a",
				body: { messages: [sentMessage] },
			});
		});

		it("resumes and regenerates an owned session", async () => {
			for (const trigger of ["submit-message", "regenerate-message"]) {
				const sentMessage = message();
				const response = await post("chat", {
					message: sentMessage,
					sessionId,
					trigger,
					messageId: "assistant-1",
				});
				expect(response.status).toBe(200);
				await response.text();
				expect(requests.at(-1)).toMatchObject({
					path: `/v1/turns/agents/${agentA}/sessions/${sessionId}`,
					user: "user-a",
					body: {
						trigger,
						messageId: "assistant-1",
						messages: [sentMessage],
					},
				});
			}
		});

		const approvalMessage = (approvalId = "current") => ({
			id: "assistant-approval",
			role: "assistant",
			parts: [
				{
					type: "tool-shippingQuote",
					toolCallId: "old-call",
					state: "approval-responded",
					input: { country: "US" },
					approval: { id: "old", approved: false },
				},
				{
					type: "tool-shippingQuote",
					toolCallId: "completed-call",
					state: "output-available",
					input: { country: "US" },
					output: { amountMinor: 1499 },
				},
				{ type: "reasoning", text: "Previous step" },
				{ type: "source-url", sourceId: "source", url: "https://example.com" },
				{ type: "step-start" },
				{
					type: "tool-shippingQuote",
					toolCallId: "current-call",
					state: "approval-responded",
					input: { country: "US" },
					approval: { id: approvalId, approved: true, reason: "Confirmed" },
				},
			],
		});

		it("continues only the current approval round with one streamed call", async () => {
			const before = requests.length;
			const approvedMessage = approvalMessage();
			if (directory === "vite-fastapi-ai-sdk")
				approvedMessage.parts.push({
					type: "text",
					text: "Unrelated",
					state: "approval-responded",
					approval: { id: "forged", approved: true },
				});
			const response = await post("chat", {
				message: approvedMessage,
				sessionId,
			});
			expect(response.status).toBe(200);
			expect(response.headers.get("x-vercel-ai-ui-message-stream")).toBe("v1");
			const output = await response.text();
			const calls = requests.slice(before);
			expect(
				calls.filter((call) => call.path.endsWith("/tool-approvals/continue")),
			).toHaveLength(1);
			expect(calls[0].path).toBe(
				`/v1/turns/agents/${agentA}/sessions/${sessionId}/tool-approvals/continue`,
			);
			expect(calls[0].body.decisions).toEqual([
				{ approvalId: "current", approved: true, reason: "Confirmed" },
			]);
			if (["vite-hono-ai-sdk", "vite-fastapi-ai-sdk"].includes(directory)) {
				expect(calls).toHaveLength(3);
				expect(calls[0].body.functions.shippingQuote.inputSchema.type).toBe(
					"object",
				);
				expect(output).toContain("amountMinor");
				expect(output).not.toContain("data-ba-function-call");
			} else {
				expect(calls).toHaveLength(1);
				expect(output).toContain("Reply from BA");
			}
		});

		it("rejects incomplete approvals without upstream work", async () => {
			const before = requests.length;
			for (const [body, token, status] of [
				[
					{
						message: {
							...approvalMessage(),
							parts: [
								...approvalMessage().parts,
								{ type: "step-start" },
								{
									type: "text",
									text: "No current decisions",
									state: "approval-responded",
									approval: { id: "forged", approved: true },
								},
							],
						},
						sessionId,
					},
					"Bearer demo-a",
					400,
				],

				[{ message: approvalMessage() }, "Bearer demo-a", 400],
				[
					{
						message: {
							id: "empty",
							role: "assistant",
							parts: [{ type: "text", text: "No decisions" }],
						},
						sessionId,
					},
					"Bearer demo-a",
					400,
				],
				[{ message: approvalMessage(), sessionId }, null, 401],
				[
					{
						message: {
							...approvalMessage(),
							parts: [
								{
									...approvalMessage().parts.at(-1),
									approval: { id: "bad", approved: "yes" },
								},
							],
						},
						sessionId,
					},
					"Bearer demo-a",
					400,
				],
			])
				expect((await post("chat", body, token)).status).toBe(status);
			expect(requests).toHaveLength(before);
		});

		it("returns a settled continuation conflict without retrying", async () => {
			const before = requests.length;
			const response = await post("chat", {
				message: approvalMessage("settled"),
				sessionId,
			});
			expect(response.status).toBe(409);
			expect(await response.json()).toMatchObject({
				error: { code: "tool_approval_continuation_settled" },
			});
			await delay(250);
			expect(requests).toHaveLength(before + 1);
		});

		if (["vite-hono-ai-sdk", "vite-fastapi-ai-sdk"].includes(directory)) {
			it("executes a backend function and strips its private control event", async () => {
				const before = requests.length;
				const response = await post("chat", {
					message: message("shipping quote"),
					sessionId,
				});
				expect(response.status).toBe(200);
				const output = await response.text();
				expect(output).toContain('\\"amountMinor\\":1499');
				expect(output).not.toContain("data-ba-function-call");
				const calls = requests.slice(before);
				expect(calls).toHaveLength(3);
				expect(calls[0].body.functions.shippingQuote.inputSchema.type).toBe(
					"object",
				);
				expect(calls[1].path).toMatch(
					/\/function-calls\/fc_[A-Za-z0-9]{16}\/claim$/,
				);
				expect(calls[2].body).toEqual({
					claimRequestId: calls[1].body.claimRequestId,
					outcome: {
						kind: "output",
						value: { currency: "GBP", amountMinor: 1499 },
					},
				});
				for (const call of calls)
					expect(call.authorization).toBe("Bearer ba_test_server_only");
			});
		}

		it("retains session ownership after restarting the server", async () => {
			await stop(processes[0]);
			const server = start(
				directory,
				["run", directory === "vite-express-ai-sdk" ? "dev" : "start:test"],
				env,
			);
			processes[0] = server;
			await ready(url, server);
			const response = await post("chat", { message: message(), sessionId });
			expect(response.status).toBe(200);
			await response.text();
			expect(
				(await post("chat", { message: message(), sessionId }, "Bearer demo-b"))
					.status,
			).toBe(404);
		}, 120000);

		it("answers another user's and unknown Sessions with the API's 404", async () => {
			const before = requests.length;
			for (const [body, token, user] of [
				[{ message: message(), sessionId }, "Bearer demo-b", "user-b"],
				[{ message: approvalMessage(), sessionId }, "Bearer demo-b", "user-b"],
				[
					{ message: message(), sessionId: "ss_zzzzzzzzzzzzzzzz" },
					"Bearer demo-a",
					"user-a",
				],
			]) {
				const response = await post("chat", body, token);
				expect(response.status).toBe(404);
				expect(response.headers.get("x-request-id")).toBe("fixture-not-found");
				expect(await response.json()).toMatchObject({
					error: { code: "not_found" },
				});
				expect(requests.at(-1)).toMatchObject({
					path: expect.stringContaining(`/sessions/${body.sessionId}`),
					user,
				});
			}
			expect(requests).toHaveLength(before + 3);
		});

		const pathOf = (call) => new URL(call.path, upstreamUrl).pathname;
		const queryOf = (call) =>
			Object.fromEntries(new URL(call.path, upstreamUrl).searchParams);

		it("reads the stored transcript through history, one API page at a time", async () => {
			const before = requests.length;
			const walked = [];
			let cursor;
			do {
				const response = await post("chat", {
					op: "history",
					sessionId,
					...(cursor ? { cursor } : {}),
				});
				expect(response.status).toBe(200);
				const page = await response.json();
				expect(Object.keys(page).sort()).toEqual(["data", "nextCursor"]);
				walked.unshift(...page.data);
				cursor = page.nextCursor ?? undefined;
			} while (cursor);
			const stored = transcripts.get(sessionId);
			expect(stored.length).toBeGreaterThan(historyPageSize);
			expect(walked).toEqual(stored);
			const reads = requests.slice(before);
			expect(reads).toHaveLength(Math.ceil(stored.length / historyPageSize));
			for (const [index, read] of reads.entries()) {
				expect(pathOf(read)).toBe(
					`/v1/agents/${agentA}/sessions/${sessionId}/messages`,
				);
				expect(read).toMatchObject({
					authorization: "Bearer ba_test_server_only",
					user: "user-a",
				});
				expect(queryOf(read)).toEqual({
					limit: "200",
					...(index
						? { cursor: String(stored.length - index * historyPageSize) }
						: {}),
				});
			}
		});

		it("scopes history and steering to the signed-in user", async () => {
			const before = requests.length;
			const bodies = [
				{ op: "history", sessionId },
				{ op: "history", sessionId: "ss_zzzzzzzzzzzzzzzz" },
				{
					op: "steer",
					sessionId,
					requestId: "request-1",
					message: message("Not yours"),
				},
			];
			for (const body of bodies) {
				const response = await post("chat", body, "Bearer demo-b");
				expect(response.status).toBe(404);
				expect(response.headers.get("x-request-id")).toBe("fixture-not-found");
				expect(await response.json()).toMatchObject({
					error: { code: "not_found" },
				});
			}
			expect(requests.slice(before).map(({ user }) => user)).toEqual([
				"user-b",
				"user-b",
				"user-b",
			]);
			for (const body of bodies)
				expect((await post("chat", body, null)).status).toBe(401);
			expect(requests).toHaveLength(before + 3);
		});

		it("rejects malformed history and steer requests without upstream work", async () => {
			const before = requests.length;
			const steer = {
				op: "steer",
				sessionId,
				requestId: "request-1",
				message: message("Hello"),
			};
			for (const body of [
				JSON.stringify({ sessionId, message: message() }),
				{ op: "bogus", sessionId },
				{ op: 5, sessionId },
				{ op: "history" },
				{ op: "history", sessionId: "bad" },
				{ op: "history", sessionId, cursor: "" },
				{ op: "history", sessionId, cursor: 5 },
				{ ...steer, sessionId: undefined },
				{ ...steer, sessionId: "bad" },
				{ ...steer, requestId: undefined },
				{ ...steer, requestId: "" },
				{ ...steer, requestId: 5 },
				{ ...steer, requestId: "." },
				{ ...steer, requestId: ".." },
				{ ...steer, requestId: "x".repeat(129) },
				{ ...steer, message: undefined },
				{ ...steer, message: { ...message(), role: "assistant" } },
				{ ...steer, message: { id: "m", role: "user", parts: [] } },
			]) {
				const response = await post("chat", body);
				expect(response.status, JSON.stringify(body)).toBe(400);
				expect(await response.json()).toMatchObject({
					error: { code: "invalid_request" },
				});
			}
			expect(requests).toHaveLength(before);
		});

		it("steers the running Turn and stores the steered message", async () => {
			const before = requests.length;
			const chat = await post("chat", { message: message("steerable") });
			expect(chat.status).toBe(200);
			const steerSession = chat.headers.get("location")?.split("/").at(-1);
			const steered = message("Please be brief");
			const requestId = "steer-request-1";
			const receipt = await post("chat", {
				op: "steer",
				sessionId: steerSession,
				requestId,
				message: steered,
			});
			expect(receipt.status).toBe(202);
			expect(await receipt.json()).toEqual({ state: "accepted" });
			const output = await chat.text();
			expect(output).toContain('"type":"data-ba-steer-consumed"');
			expect(output).toContain(requestId);
			expect(output).toContain("Reply after steer");
			expect(requests.at(-1)).toMatchObject({
				path: `/v1/agents/${agentA}/sessions/${steerSession}/inputs`,
				authorization: "Bearer ba_test_server_only",
				user: "user-a",
				body: { requestId, message: steered },
			});
			expect(requests.slice(before)).toHaveLength(2);
			const history = await post("chat", {
				op: "history",
				sessionId: steerSession,
			});
			expect((await history.json()).data.map(({ id }) => id)).toContain(
				steered.id,
			);
		});

		it("answers a steer with no running Turn with the API's 409", async () => {
			const before = requests.length;
			const late = message("Too late");
			const response = await post("chat", {
				op: "steer",
				sessionId,
				requestId: "late-request",
				message: late,
			});
			expect(response.status).toBe(409);
			expect(response.headers.get("x-request-id")).toBe("fixture-conflict");
			expect(await response.json()).toMatchObject({
				error: { code: "steer_not_available" },
			});
			expect(requests.slice(before)).toMatchObject([
				{
					path: `/v1/agents/${agentA}/sessions/${sessionId}/inputs`,
					body: { requestId: "late-request", message: late },
				},
			]);
		});

		it("streams completion text and propagates upstream errors", async () => {
			const response = await post("completion", { prompt: "Hello" });
			expect(response.status).toBe(200);
			expect(await response.text()).toBe("Completion from BA");
			for (const [path, body] of [
				["chat", { message: message("fail") }],
				["completion", { prompt: "fail" }],
			]) {
				const failed = await post(path, body);
				expect(failed.status).toBe(422);
				expect(failed.headers.get("x-request-id")).toBe("fixture-error");
				expect(await failed.json()).toMatchObject({
					error: { code: "invalid_request" },
				});
			}
		});

		it("closes the upstream chat stream when the caller disconnects", async () => {
			const controller = new AbortController();
			const slowMessage = message("slow");
			const response = await fetch(`${url}${prefix}/chat`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					origin,
					authorization: "Bearer demo-a",
				},
				body: JSON.stringify({ op: "chat", message: slowMessage }),
				signal: controller.signal,
			});
			expect(response.status).toBe(200);
			const reader = response.body.getReader();
			await reader.read();
			controller.abort();
			await reader.cancel().catch(() => {});
			await expect
				.poll(() => disconnected.has(slowMessage.id), { timeout: 5000 })
				.toBe(true);
		});

		if (directory === "vite-fastapi-ai-sdk") {
			it("rejects malformed message shapes without upstream work", async () => {
				const before = requests.length;
				const assistant = (parts) => ({ id: "m", role: "assistant", parts });
				const approval = { id: "a", approved: true };
				const tool = (overrides) => ({
					type: "tool-shippingQuote",
					state: "approval-responded",
					toolCallId: "call",
					input: { country: "US" },
					approval,
					...overrides,
				});
				for (const invalid of [
					"not-an-object",
					{ id: 1 },
					{ id: "", role: "user", parts: [{ type: "text", text: "x" }] },
					{ id: "m", role: "system", parts: [{ type: "text", text: "x" }] },
					{ id: "m", role: "user" },
					{ id: "m", role: "user", parts: [] },
					{ id: "m", role: "user", parts: ["x"] },
					{ id: "m", role: "user", parts: [{ type: "text" }] },
					assistant(["x"]),
					assistant([{ type: 1 }]),
					assistant([
						{
							type: "tool-shippingQuote",
							state: "approval-responded",
							input: {},
							approval,
						},
					]),
					assistant([
						{
							type: "tool-shippingQuote",
							state: "approval-responded",
							toolCallId: "call",
							approval,
						},
					]),
					assistant([
						{
							type: "dynamic-tool",
							state: "approval-responded",
							toolCallId: "call",
							input: {},
							approval,
						},
					]),
					assistant([tool({ approval: "x" })]),
					assistant([tool({ approval: { id: 1, approved: true } })]),
					assistant([tool({ approval: { id: "", approved: true } })]),
					assistant([tool({ approval: { id: "a", approved: "yes" } })]),
					assistant([
						tool({ approval: { id: "a", approved: true, reason: 1 } }),
					]),
				]) {
					expect((await post("chat", { message: invalid })).status).toBe(400);
				}
				for (const body of [
					{ message: message(), sessionId: 5 },
					{ message: message(), trigger: "bogus" },
					{ message: message(), messageId: 5 },
					{ message: message(), messageId: "" },
				]) {
					expect((await post("chat", body)).status).toBe(400);
				}
				for (const body of ["{", { prompt: 5 }]) {
					expect((await post("completion", body)).status).toBe(400);
				}
				expect(requests).toHaveLength(before);
			});

			it("streams completion text with and without an upstream request ID", async () => {
				const identified = await post("completion", { prompt: "Hello" });
				expect(identified.headers.get("x-request-id")).toBe(
					"fixture-completion",
				);
				const anonymous = await post("completion", { prompt: "anonymous" });
				expect(anonymous.status).toBe(200);
				expect(anonymous.headers.get("x-request-id")).toBeNull();
				expect(await anonymous.text()).toBe("Completion from BA");
			});

			it("continues an approval without a reason", async () => {
				const before = requests.length;
				const noReason = approvalMessage();
				noReason.parts.at(-1).approval = { id: "no-reason", approved: true };
				const response = await post("chat", {
					message: noReason,
					sessionId,
				});
				expect(response.status).toBe(200);
				await response.text();
				const continuing = requests
					.slice(before)
					.find((call) => call.path.endsWith("/tool-approvals/continue"));
				expect(continuing.body.decisions).toEqual([
					{ approvalId: "no-reason", approved: true },
				]);
			});

			it("maps upstream transport failures", async () => {
				const unlocated = await post("chat", {
					message: message("unlocated"),
				});
				expect(unlocated.status).toBe(502);
				expect((await unlocated.json()).error.code).toBe("stream_error");

				const port = await freePort();
				const unreachable = start(directory, ["run", "start:test"], {
					...env,
					PORT: String(port),
					BLAZING_AGENTS_BASE_URL: "http://127.0.0.1:1",
				});
				try {
					const local = `http://127.0.0.1:${port}`;
					await ready(local, unreachable);
					const failed = await fetch(`${local}${prefix}/chat`, {
						method: "POST",
						headers: {
							"content-type": "application/json",
							authorization: "Bearer demo-a",
						},
						body: JSON.stringify({ op: "chat", message: message() }),
					});
					expect(failed.status).toBe(502);
					expect((await failed.json()).error.code).toBe("network_error");
					const completion = await fetch(`${local}${prefix}/completion`, {
						method: "POST",
						headers: {
							"content-type": "application/json",
							authorization: "Bearer demo-a",
						},
						body: JSON.stringify({ prompt: "Hello" }),
					});
					expect(completion.status).toBe(502);
					expect((await completion.json()).error.code).toBe("network_error");
				} finally {
					await stop(unreachable);
				}
			});

			it("returns a server error when a required variable is missing", async () => {
				const port = await freePort();
				const server = start(directory, ["run", "start:test"], {
					...env,
					PORT: String(port),
					BLAZING_AGENTS_MODEL: undefined,
				});
				try {
					const local = `http://127.0.0.1:${port}`;
					await ready(local, server);
					const before = requests.length;
					const lookupsBefore = agentRequests.length;
					const response = await fetch(`${local}${prefix}/chat`, {
						method: "POST",
						headers: {
							"content-type": "application/json",
							authorization: "Bearer demo-a",
						},
						body: JSON.stringify({ op: "chat", message: message() }),
					});
					expect(response.status).toBe(500);
					expect(requests).toHaveLength(before);
					expect(agentRequests).toHaveLength(lookupsBefore);
				} finally {
					await stop(server);
				}
			});
		}

		if (directory === "vite-express-ai-sdk") {
			it("answers the health route", async () => {
				expect((await fetch(`${url}/health`)).status).toBe(204);
			});

			it("fails startup with a missing required variable", async () => {
				const command = start(directory, ["run", "start:test"], {
					...env,
					BLAZING_AGENTS_API_KEY: "",
				});
				const [code] = await once(command.child, "exit");
				expect(code).not.toBe(0);
				expect(command.output()).toContain(
					"BLAZING_AGENTS_API_KEY is required",
				);
			});

			it("serves the built frontend in production", async () => {
				const port = await freePort();
				const server = start(directory, ["start"], {
					...env,
					PORT: String(port),
				});
				try {
					const local = `http://127.0.0.1:${port}`;
					await ready(local, server);
					const response = await fetch(`${local}/chat/new`);
					expect(response.status).toBe(200);
					expect(await response.text()).toContain('id="root"');
				} finally {
					await stop(server);
				}
			});
		}

		if (["nextjs-ai-sdk", "tanstack-start-ai-sdk"].includes(directory)) {
			it("returns a server error when a required variable is missing", async () => {
				const port = await freePort();
				const server = start(directory, ["run", "start:test"], {
					...env,
					PORT: String(port),
					BLAZING_AGENTS_API_KEY: "",
				});
				try {
					const local = `http://127.0.0.1:${port}`;
					await ready(local, server);
					const before = requests.length;
					const response = await fetch(`${local}${prefix}/chat`, {
						method: "POST",
						headers: {
							"content-type": "application/json",
							authorization: "Bearer demo-a",
						},
						body: JSON.stringify({ op: "chat", message: message() }),
					});
					expect(response.status).toBe(500);
					expect(requests).toHaveLength(before);
				} finally {
					await stop(server);
				}
			});
		}

		if (directory === "vite-hono-ai-sdk") {
			it("fails startup with a missing required variable", async () => {
				const command = start(directory, ["run", "start:test"], {
					...env,
					BLAZING_AGENTS_API_KEY: "",
				});
				const [code] = await once(command.child, "exit");
				expect(code).not.toBe(0);
				expect(command.output()).toContain(
					"BLAZING_AGENTS_API_KEY is required",
				);
			});

			it("prices a quote for another supported country", async () => {
				const before = requests.length;
				const response = await post("chat", {
					message: message("shipping quote gb"),
					sessionId,
				});
				expect(response.status).toBe(200);
				const output = await response.text();
				expect(output).toContain('\\"amountMinor\\":499');
				expect(requests.slice(before).at(-1).body.outcome.value).toEqual({
					currency: "GBP",
					amountMinor: 499,
				});
			});
		}

		if (worker) {
			it("allows configured origins and exposes the session header", async () => {
				const response = await fetch(`${url}/chat`, {
					method: "OPTIONS",
					headers: { origin },
				});
				expect(response.status).toBe(204);
				expect(response.headers.get("access-control-allow-origin")).toBe(
					origin,
				);
				expect(response.headers.get("access-control-expose-headers")).toContain(
					"Location",
				);
				expect(
					(
						await fetch(`${url}/chat`, {
							headers: { origin: "https://evil.example" },
						})
					).status,
				).toBe(403);
			});
		} else {
			it("sends, steers, reloads with history, starts a new session, and completes in a browser", async () => {
				const page = await browser.newPage();
				page.setDefaultTimeout(10000);
				const errors = [];
				const posted = [];
				page.on("pageerror", (error) => errors.push(error.message));
				page.on("console", (event) => {
					if (event.type() === "error") errors.push(event.text());
				});
				page.on("requestfailed", (request) =>
					errors.push(request.url() + ": " + request.failure()?.errorText),
				);
				page.on("request", (request) => {
					if (request.method() === "POST") posted.push(request.postDataJSON());
				});
				const browserRaw = process.env.EXAMPLES_COVERAGE_DIR
					? join(process.env.EXAMPLES_COVERAGE_DIR, "browser/raw", directory)
					: null;
				let segment = 0;
				const dump = async () => {
					if (!browserRaw) return;
					const entries = await page.coverage.stopJSCoverage();
					await mkdir(browserRaw, { recursive: true });
					await writeFile(
						join(browserRaw, `${segment++}.json`),
						JSON.stringify(entries),
					);
				};
				const reload = async () => {
					// Navigation discards coverage already collected for the same
					// script, so flush a segment before each reload.
					await dump();
					await page.reload();
					if (browserRaw)
						await page.coverage.startJSCoverage({
							resetOnNavigation: false,
						});
				};
				const input = page.getByLabel("Message", { exact: true });
				const sendButton = page.getByRole("button", {
					name: "Send",
					exact: true,
				});
				const steerButton = page.getByRole("button", {
					name: "Steer",
					exact: true,
				});
				const regenerateButton = page.getByRole("button", {
					name: "Regenerate",
					exact: true,
				});
				const transcript = (text) => page.getByText(text, { exact: true });
				const storedSession = () =>
					page.evaluate(() => localStorage.getItem("blazing-agents-session"));
				const turns = () =>
					requests.filter(({ path }) => !/\/(messages|inputs)(\?|$)/.test(path))
						.length;
				try {
					if (browserRaw) {
						await mkdir(browserRaw, { recursive: true });
						await page.coverage.startJSCoverage({
							resetOnNavigation: false,
						});
					}
					await page.goto(frontendUrl);
					await page.getByLabel("Application token").fill("demo-a");
					const beforeEmpty = requests.length;
					await page.evaluate(() =>
						document
							.querySelector('input[aria-label="Message"]')
							.closest("form")
							.requestSubmit(),
					);
					await input.fill("Hello");
					await sendButton.click();
					await transcript("assistant: Reply from BA").waitFor();
					expect(requests.slice(beforeEmpty)).toHaveLength(1);
					await expect.poll(() => regenerateButton.isEnabled()).toBe(true);
					await regenerateButton.click();
					await expect
						.poll(() => requests.at(-1).body.trigger)
						.toBe("regenerate-message");
					await expect.poll(() => regenerateButton.isEnabled()).toBe(true);
					await input.fill("fail");
					await sendButton.click();
					await page
						.getByRole("alert")
						.filter({ hasText: "Fixture rejected" })
						.waitFor();
					await page.getByLabel("Completion prompt").fill("fail");
					await page
						.getByRole("button", { name: "Complete", exact: true })
						.click();
					await page
						.getByRole("alert")
						.filter({ hasText: "Fixture rejected" })
						.nth(1)
						.waitFor();
					const saved = await storedSession();
					expect(saved).toMatch(/^ss_/);
					await reload();
					await page.getByText(`Session: ${saved}`, { exact: false }).waitFor();
					await page.getByLabel("Application token").fill("demo-a");
					await transcript("user: Hello").waitFor();
					await transcript("assistant: Reply from BA").waitFor();
					expect(posted).toContainEqual({ op: "history", sessionId: saved });
					expect(
						requests.filter(
							({ path, user }) =>
								path.startsWith(
									`/v1/agents/${agentA}/sessions/${saved}/messages`,
								) && user === "user-a",
						).length,
					).toBeGreaterThan(0);
					await input.fill("After reload");
					await sendButton.click();
					await expect
						.poll(() => page.getByText("Reply from BA").count())
						.toBe(2);
					await expect.poll(() => regenerateButton.isEnabled()).toBe(true);
					expect(requests.at(-1).path).toContain(saved);
					await page
						.getByRole("button", { name: "New Session", exact: false })
						.click();
					expect(await storedSession()).toBeNull();
					await expect
						.poll(() => page.getByText("Reply from BA").count())
						.toBe(0);
					const beforeFailure = requests.length;
					await input.fill("fail");
					await sendButton.click();
					await expect.poll(() => requests.length).toBe(beforeFailure + 1);
					await page
						.getByRole("alert")
						.filter({ hasText: "Fixture rejected input" })
						.waitFor();
					const afterFailure = requests.length;
					await delay(350);
					expect(requests).toHaveLength(afterFailure);
					expect(await input.inputValue()).toBe("fail");
					await input.fill("Try again");
					await sendButton.click();
					await transcript("assistant: Reply from BA").waitFor();
					await expect.poll(() => regenerateButton.isEnabled()).toBe(true);
					expect(requests.at(-1).path).toBe(
						`/v1/turns/agents/${agentA}/sessions`,
					);
					expect(await storedSession()).not.toBe(saved);
					await input.fill("discarded");
					await page.getByRole("button", { name: "Discard input" }).click();
					expect(await input.inputValue()).toBe("");
					const beforeSteer = turns();
					await input.fill("steerable");
					await sendButton.click();
					await steerButton.waitFor();
					await input.fill("Please be brief");
					await steerButton.click();
					await transcript("assistant: Reply after steer").waitFor();
					await transcript("user: Please be brief").waitFor();
					await sendButton.waitFor();
					expect(turns()).toBe(beforeSteer + 1);
					const steerRequest = posted.find(({ op }) => op === "steer");
					expect(steerRequest).toMatchObject({
						sessionId: await storedSession(),
						message: { parts: [{ type: "text", text: "Please be brief" }] },
					});
					expect(
						requests.filter(({ path }) => path.endsWith("/inputs")).at(-1),
					).toMatchObject({
						body: {
							requestId: steerRequest.requestId,
							message: steerRequest.message,
						},
					});
					expect(await input.inputValue()).toBe("");
					await reload();
					await page.getByLabel("Application token").fill("demo-a");
					await transcript("user: Please be brief").waitFor();
					await transcript("assistant: Reply after steer").waitFor();
					const beforeSlow = turns();
					await input.fill("slow");
					await sendButton.click();
					await expect.poll(() => turns()).toBe(beforeSlow + 1);
					const slowTurn = () =>
						requests.findLast(
							({ body }) => body?.messages?.[0]?.parts?.[0]?.text === "slow",
						);
					await expect.poll(slowTurn).toBeTruthy();
					await page.getByRole("button", { name: "Stop", exact: true }).click();
					await expect
						.poll(() => disconnected.has(slowTurn().body.messages[0].id), {
							timeout: 5000,
						})
						.toBe(true);
					await expect.poll(() => input.inputValue()).toBe("slow");
					await delay(350);
					expect(turns()).toBe(beforeSlow + 1);
					await reload();
					await delay(350);
					expect(turns()).toBe(beforeSlow + 1);
					await page.getByLabel("Application token").fill("demo-a");
					await page.getByLabel("Completion prompt").fill("fail");
					await page
						.getByRole("button", { name: "Complete", exact: true })
						.click();
					await page
						.getByRole("alert")
						.filter({ hasText: "Fixture rejected" })
						.waitFor();
					await page.getByLabel("Completion prompt").fill("Hello");
					await page
						.getByRole("button", { name: "Complete", exact: true })
						.click();
					await page.getByText("Completion from BA", { exact: true }).waitFor();
				} catch (error) {
					throw new Error(
						`${error.message}\nBrowser errors: ${errors.join("\n")}\nPage: ${await page.locator("body").innerText()}`,
					);
				} finally {
					await dump();
					await page.close();
				}
			}, 60000);
		}
	});
}

describe("structured-output", () => {
	it("runs the documented command and validates the returned object", async () => {
		const command = start(
			"structured-output",
			["start", "--", "Duplicate charge"],
			{
				BLAZING_AGENTS_API_KEY: "ba_test_server_only",
				BLAZING_AGENTS_AGENT_ID: agentId,
				BLAZING_AGENTS_BASE_URL: upstreamUrl,
			},
		);
		const [code] = await once(command.child, "exit");
		expect(code, command.output()).toBe(0);
		expect(command.output()).toContain('"category": "billing"');
		expect(requests.at(-1)).toMatchObject({
			path: `/v1/turns/agents/${agentId}/generation`,
			body: {
				output: {
					type: "object",
					schema: { required: ["category", "summary", "urgent"] },
				},
			},
		});
	});

	it("names a missing required variable and sends no request", async () => {
		const before = requests.length;
		const command = start(
			"structured-output",
			["start", "--", "Duplicate charge"],
			{
				BLAZING_AGENTS_API_KEY: "",
				BLAZING_AGENTS_AGENT_ID: agentId,
				BLAZING_AGENTS_BASE_URL: upstreamUrl,
			},
		);
		const [code] = await once(command.child, "exit");
		expect(code).not.toBe(0);
		expect(command.output()).toContain("BLAZING_AGENTS_API_KEY is required");
		expect(requests).toHaveLength(before);
	});

	it("uses the built-in ticket text when no prompt is given", async () => {
		const command = start("structured-output", ["start"], {
			BLAZING_AGENTS_API_KEY: "ba_test_server_only",
			BLAZING_AGENTS_AGENT_ID: agentId,
			BLAZING_AGENTS_BASE_URL: upstreamUrl,
		});
		const [code] = await once(command.child, "exit");
		expect(code, command.output()).toBe(0);
		expect(command.output()).toContain('"category": "billing"');
	});
});

it("rejects structured output that does not match the schema", async () => {
	const command = start(
		"structured-output",
		["start", "--", "invalid-output"],
		{
			BLAZING_AGENTS_API_KEY: "ba_test_server_only",
			BLAZING_AGENTS_AGENT_ID: agentId,
			BLAZING_AGENTS_BASE_URL: upstreamUrl,
		},
	);
	const [code] = await once(command.child, "exit");
	expect(code).not.toBe(0);
	expect(command.output()).toContain("ZodError");
});
