import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as path from "node:path";
import type { AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { Type } from "@oh-my-pi/omptype/typebox";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { ExtensionToolWrapper } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/wrapper";
import { createAcpToolApprovals } from "@oh-my-pi/pi-coding-agent/session/acp-tool-approvals";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import type { ClientBridgePermissionOutcome } from "@oh-my-pi/pi-coding-agent/session/client-bridge";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";

/**
 * Contract: an eval-spawn authorization that opens an unpublished ACP permission
 * card finishes that card when the gate settles (allowed, denied, or aborted).
 */
describe("ExtensionToolWrapper.authorize ACP permission card", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let runner: ExtensionRunner;
	const executed: unknown[] = [];

	beforeAll(async () => {
		tempDir = TempDir.createSync("@omp-spawn-acp-authorize-");
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		modelRegistry = new ModelRegistry(authStorage);
		runner = new ExtensionRunner(
			[],
			new ExtensionRuntime(),
			tempDir.path(),
			SessionManager.inMemory(),
			modelRegistry,
		);
	});

	afterAll(() => {
		runner.acpToolApprovals = undefined;
		authStorage.close();
		tempDir.removeSync();
	});

	const bash = () =>
		new ExtensionToolWrapper(
			{
				name: "bash",
				label: "Bash",
				description: "Stand-in bash tool; authorize must not run it.",
				parameters: Type.Object({ command: Type.String(), cwd: Type.Optional(Type.String()) }),
				approval: "exec",
				execute: async (_id, params) => {
					executed.push(params);
					return { content: [{ type: "text", text: "ran" }] };
				},
			},
			runner,
		);

	function approvalContext(): AgentToolContext {
		return {
			sessionManager: SessionManager.inMemory(),
			modelRegistry,
			model: undefined,
			isIdle: () => true,
			hasQueuedMessages: () => false,
			abort: () => {},
			settings: Settings.isolated({
				"tools.approvalMode": "write",
				"tools.approval": { bash: "prompt" },
			}),
		};
	}

	function installAcp(
		requestPermission: (
			call: { toolCallId: string },
			signal: AbortSignal | undefined,
		) => Promise<ClientBridgePermissionOutcome>,
		finished: { toolCallId: string; status: "completed" | "failed" }[],
	): void {
		runner.acpToolApprovals = createAcpToolApprovals(
			{
				agent: { getInterruptMode: () => "immediate" } as never,
				steeringArrivalSignal: () => new AbortController().signal,
				steeringArrivalPromote: () => false,
				waitForUser: dialog => dialog(),
			},
			{
				capabilities: { requestPermission: true },
				isToolCallPublished: async () => false,
				finishPermissionToolCall: async (toolCallId, status) => {
					finished.push({ toolCallId, status });
				},
				requestPermission: async (call, _options, signal) => requestPermission(call, signal),
			},
		);
	}

	it("finishes an unpublished ACP permission card when an eval spawn is allowed", async () => {
		const opened: string[] = [];
		const finished: { toolCallId: string; status: "completed" | "failed" }[] = [];
		installAcp(async call => {
			opened.push(call.toolCallId);
			return { outcome: "selected", optionId: "allow_once" };
		}, finished);
		try {
			await bash().authorize(
				"eval-spawn-acp-allow",
				{ command: "touch /tmp/x", cwd: "/work" },
				undefined,
				approvalContext(),
			);
			expect(opened).toHaveLength(1);
			expect(opened[0]).toStartWith("omp-side:");
			expect(finished).toEqual([{ toolCallId: opened[0], status: "completed" }]);
			expect(executed).toEqual([]);
		} finally {
			runner.acpToolApprovals = undefined;
		}
	});

	it("fails an unpublished ACP permission card when an eval spawn is denied", async () => {
		const opened: string[] = [];
		const finished: { toolCallId: string; status: "completed" | "failed" }[] = [];
		installAcp(async call => {
			opened.push(call.toolCallId);
			return { outcome: "selected", optionId: "reject_once" };
		}, finished);
		try {
			await expect(
				bash().authorize(
					"eval-spawn-acp-deny",
					{ command: "touch /tmp/x", cwd: "/work" },
					undefined,
					approvalContext(),
				),
			).rejects.toThrow("denied");
			expect(finished).toEqual([{ toolCallId: opened[0], status: "failed" }]);
			expect(executed).toEqual([]);
		} finally {
			runner.acpToolApprovals = undefined;
		}
	});

	it("fails an unpublished ACP permission card when an eval spawn wait is aborted", async () => {
		const opened = Promise.withResolvers<void>();
		const finished: { toolCallId: string; status: "completed" | "failed" }[] = [];
		const abort = new AbortController();
		installAcp(async (_call, signal) => {
			opened.resolve();
			const pending = Promise.withResolvers<ClientBridgePermissionOutcome>();
			signal?.addEventListener("abort", () => pending.resolve({ outcome: "cancelled" }), { once: true });
			return await pending.promise;
		}, finished);
		try {
			const run = bash().authorize(
				"eval-spawn-acp-abort",
				{ command: "touch /tmp/x", cwd: "/work" },
				abort.signal,
				approvalContext(),
			);
			await opened.promise;
			abort.abort();
			await expect(run).rejects.toThrow("cancelled");
			expect(finished).toHaveLength(1);
			expect(finished[0]?.toolCallId).toStartWith("omp-side:");
			expect(finished[0]?.status).toBe("failed");
			expect(executed).toEqual([]);
		} finally {
			runner.acpToolApprovals = undefined;
		}
	});
});
