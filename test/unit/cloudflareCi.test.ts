import { describe, it, expect } from 'vitest';
import { CloudflareCiService, type SandboxExecutor } from '../../worker/services/ci/cloudflareCiService';

function createMockKV(initial: Record<string, string> = {}): KVNamespace {
	const store = new Map<string, string>(Object.entries(initial));
	return {
		get: async (k: string) => store.get(k) ?? null,
		put: async (k: string, v: string) => {
			store.set(k, v);
		},
		delete: async (k: string) => {
			store.delete(k);
		},
	} as unknown as KVNamespace;
}

describe('Cloudflare CI Pre-PR Verification Engine', () => {
	it('1. Executes successful build & test pipeline, settles budget, and cleans up sandbox', async () => {
		const destroyed: string[] = [];
		const executedInstances: string[] = [];
		const sandbox: SandboxExecutor = {
			executeCommands: async (instanceId, commands) => {
				executedInstances.push(instanceId);
				return {
					success: true,
					results: [{ command: commands[0], success: true, output: 'ok', exitCode: 0 }],
				};
			},
			destroyInstance: async (instanceId) => {
				destroyed.push(instanceId);
			},
		};

		const env = { VibecoderStore: createMockKV() } as unknown as Env;
		const res = await CloudflareCiService.runPipeline(
			env,
			{
				tenantId: 'tenant-alpha',
				repository: 'choketrax/vibe-disposable-acceptance',
				branch: 'vibe/fix-1',
				commitSha: 'abc1234',
				steps: [
					{ name: 'typecheck', command: 'bun run typecheck' },
					{ name: 'test', command: 'bun test' },
				],
			},
			sandbox
		);

		expect(res.success).toBe(true);
		expect(res.cancelled).toBe(false);
		expect(res.cleanedUp).toBe(true);
		expect(res.steps.length).toBe(2);
		expect(res.budgetReservationId).toBeDefined();
		expect(res.settledCostUsd).toBe(0.02);
		expect(executedInstances[0]).toContain('ci-tenant-alpha-');
		expect(destroyed.length).toBe(1);
	});

	it('2. Handles failed builds with bounded retries and still cleans up sandbox', async () => {
		const destroyed: string[] = [];
		const sandbox: SandboxExecutor = {
			executeCommands: async (_id, commands) => ({
				success: false,
				results: [{ command: commands[0], success: false, output: 'TS2322 error', exitCode: 1 }],
			}),
			destroyInstance: async (id) => {
				destroyed.push(id);
			},
		};

		const env = { VibecoderStore: createMockKV() } as unknown as Env;
		const res = await CloudflareCiService.runPipeline(
			env,
			{
				tenantId: 'tenant-alpha',
				repository: 'choketrax/vibe-disposable-acceptance',
				branch: 'vibe/broken',
				commitSha: 'def5678',
				steps: [{ name: 'typecheck', command: 'bun run typecheck', maxRetries: 1 }],
			},
			sandbox
		);

		expect(res.success).toBe(false);
		expect(res.steps[0].attempts).toBe(2);
		expect(res.steps[0].exitCode).toBe(1);
		expect(res.cleanedUp).toBe(true);
		expect(destroyed.length).toBe(1);
	});

	it('3. Rejects over-budget operations before spinning up sandbox', async () => {
		let sandboxCalled = false;
		const sandbox: SandboxExecutor = {
			executeCommands: async () => {
				sandboxCalled = true;
				return { success: true, results: [] };
			},
		};

		const env = {
			VibecoderStore: createMockKV({ 'spend:tenant:tenant-broke:balance': '9.95' }),
		} as unknown as Env;

		const res = await CloudflareCiService.runPipeline(
			env,
			{
				tenantId: 'tenant-broke',
				repository: 'choketrax/vibe-disposable-acceptance',
				branch: 'main',
				commitSha: '111',
				maxCostUsd: 0.25,
				steps: [{ name: 'test', command: 'bun test' }],
			},
			sandbox
		);

		expect(res.success).toBe(false);
		expect(res.error).toContain('Budget limit');
		expect(sandboxCalled).toBe(false);
		expect(res.cleanedUp).toBe(true);
	});

	it('4. Enforces tenant isolation (rejects missing tenantId)', async () => {
		const sandbox: SandboxExecutor = {
			executeCommands: async () => ({ success: true, results: [] }),
		};
		const env = { VibecoderStore: createMockKV() } as unknown as Env;
		const res = await CloudflareCiService.runPipeline(
			env,
			{
				tenantId: '',
				repository: 'choketrax/vibe-disposable-acceptance',
				branch: 'main',
				commitSha: '111',
				steps: [{ name: 'test', command: 'bun test' }],
			},
			sandbox
		);
		expect(res.success).toBe(false);
		expect(res.error).toContain('Tenant ID and repository are required');
	});

	it('5. Supports cancellation via AbortSignal and cleans up sandbox', async () => {
		const controller = new AbortController();
		controller.abort();
		const destroyed: string[] = [];
		const sandbox: SandboxExecutor = {
			executeCommands: async () => ({ success: true, results: [] }),
			destroyInstance: async (id) => {
				destroyed.push(id);
			},
		};

		const env = { VibecoderStore: createMockKV() } as unknown as Env;
		const res = await CloudflareCiService.runPipeline(
			env,
			{
				tenantId: 'tenant-cancel',
				repository: 'choketrax/vibe-disposable-acceptance',
				branch: 'main',
				commitSha: '111',
				signal: controller.signal,
				steps: [{ name: 'test', command: 'bun test' }],
			},
			sandbox
		);

		expect(res.success).toBe(false);
		expect(res.cancelled).toBe(true);
		expect(res.cleanedUp).toBe(true);
		expect(destroyed.length).toBe(1);
	});

	it('6. Populates and hits dependency cache across runs', async () => {
		const kv = createMockKV();
		const env = { VibecoderStore: kv } as unknown as Env;
		const sandbox: SandboxExecutor = {
			executeCommands: async (_id, cmds) => ({
				success: true,
				results: [{ command: cmds[0], success: true, output: 'ok', exitCode: 0 }],
			}),
		};

		const req = {
			tenantId: 'tenant-cache',
			repository: 'choketrax/vibe-disposable-acceptance',
			branch: 'main',
			commitSha: '111',
			cacheKey: 'bun-lock-hash-v1',
			steps: [{ name: 'install', command: 'bun install' }],
		};

		const run1 = await CloudflareCiService.runPipeline(env, req, sandbox);
		expect(run1.cacheHit).toBe(false);

		const run2 = await CloudflareCiService.runPipeline(env, req, sandbox);
		expect(run2.cacheHit).toBe(true);
	});

	it('7. Enforces idempotent budget settlement via DORateLimitStore without double charging', async () => {
		const storage = new Map<string, any>();
		const mockDOStub = {
			reserveBudget: async (tenantId: string, _taskId: string, maxCostUsd: number, ceilingUsd: number) => {
				const reservations = storage.get(`spend:${tenantId}:reservations`) || {};
				const resId = `res_idemp_${Date.now()}`;
				reservations[resId] = maxCostUsd;
				storage.set(`spend:${tenantId}:reservations`, reservations);
				return { success: true, reservationId: resId, reservedUsd: maxCostUsd, remainingBudgetUsd: ceilingUsd - maxCostUsd };
			},
			settleBudget: async (tenantId: string, reservationId: string, actualCostUsd: number, ceilingUsd: number) => {
				const settledKey = `spend:settled:${reservationId}`;
				let spent = storage.get(`spend:${tenantId}:spent`) || 0;
				const reservations = storage.get(`spend:${tenantId}:reservations`) || {};
				if (storage.has(settledKey)) {
					return { success: true, settledUsd: storage.get(settledKey), totalSpentUsd: spent, remainingBudgetUsd: ceilingUsd - spent, alreadySettled: true };
				}
				delete reservations[reservationId];
				spent += actualCostUsd;
				storage.set(settledKey, actualCostUsd);
				storage.set(`spend:${tenantId}:spent`, spent);
				storage.set(`spend:${tenantId}:reservations`, reservations);
				return { success: true, settledUsd: actualCostUsd, totalSpentUsd: spent, remainingBudgetUsd: ceilingUsd - spent, alreadySettled: false };
			},
		};

		const { SpendControlBudgetService } = await import('../../worker/services/spend-control/budgetService');
		const env = { DORateLimitStore: { getByName: () => mockDOStub } } as unknown as Env;

		const res = await SpendControlBudgetService.reserveBudget(env, { tenantId: 't1', taskId: 'ci-1', maxCostUsd: 0.25 });
		const s1 = await SpendControlBudgetService.settleBudget(env, { tenantId: 't1', reservationId: res.reservationId, actualCostUsd: 0.02 });
		const s2 = await SpendControlBudgetService.settleBudget(env, { tenantId: 't1', reservationId: res.reservationId, actualCostUsd: 0.02 });

		expect(s1.totalSpentUsd).toBe(0.02);
		expect(s2.totalSpentUsd).toBe(0.02);
		expect((s2 as any).alreadySettled).toBe(true);
	});

	it('8. Required pipeline stages fail closed when scripts are missing (no --if-present)', async () => {
		const { AUTHORIZED_CI_PIPELINES } = await import('../../worker/services/ci/cloudflareCiService');
		for (const preset of ['verify', 'build-and-test'] as const) {
			for (const step of AUTHORIZED_CI_PIPELINES[preset]) {
				expect(step.command).not.toContain('--if-present');
			}
		}
	});
});
