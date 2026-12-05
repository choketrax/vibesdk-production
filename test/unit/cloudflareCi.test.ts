import { describe, it, expect } from 'vitest';
import {
	buildSandboxInstanceId,
	CloudflareCiService,
	purgeTenantCiData,
	resolveRepoPipelineProfile,
	resolveTenantWebhookPolicy,
	type SandboxExecutor,
} from '../../worker/services/ci/cloudflareCiService';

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

	it('9. Resolves repository-aware package manager, lockfile, and scripts without mutating lockfiles', async () => {
		const { resolveRepoPipelineProfile } = await import('../../worker/services/ci/cloudflareCiService');

		const npmProfile = resolveRepoPipelineProfile(
			JSON.stringify({ scripts: { 'type-check': 'tsc --noEmit', test: 'vitest run' } }),
			['package-lock.json']
		);
		expect(npmProfile.packageManager).toBe('npm');
		expect(npmProfile.lockfile).toBe('package-lock.json');
		expect(npmProfile.installCommand).toBe('npm ci');
		expect(npmProfile.resolvedScripts.typecheck).toBe('npm run type-check');
		expect(npmProfile.resolvedScripts.test).toBe('npm run test');
		expect(npmProfile.resolvedScripts.build).toBeNull();

		const bunProfile = resolveRepoPipelineProfile(
			JSON.stringify({ scripts: { typecheck: 'tsc --noEmit', test: 'bun test', build: 'bun build' } }),
			['bun.lock']
		);
		expect(bunProfile.packageManager).toBe('bun');
		expect(bunProfile.installCommand).toBe('bun install --frozen-lockfile');
		expect(bunProfile.resolvedScripts.typecheck).toBe('bun run typecheck');
		expect(bunProfile.resolvedScripts.build).toBe('bun run build');

		const bunbProfile = resolveRepoPipelineProfile(
			JSON.stringify({ scripts: { test: 'bun test' } }),
			['bun.lockb']
		);
		expect(bunbProfile.installCommand).toBe('bun install --frozen-lockfile');
	});

	it('10. Rejects ambiguous multiple lockfiles and conflicting packageManager declarations', async () => {
		const { resolveRepoPipelineProfile } = await import('../../worker/services/ci/cloudflareCiService');

		expect(() =>
			resolveRepoPipelineProfile(JSON.stringify({ scripts: { test: 'vitest' } }), ['package-lock.json', 'bun.lock'])
		).toThrow('Ambiguous package manager configuration');

		expect(() =>
			resolveRepoPipelineProfile(
				JSON.stringify({ packageManager: 'pnpm@9.0.0', scripts: { test: 'vitest' } }),
				['package-lock.json']
			)
		).toThrow('Conflicting package manager configuration');
	});

	it('11. Enforces tenant-specific webhook credentials and data purge isolation', async () => {
		const { resolveTenantWebhookPolicy, purgeTenantCiData } = await import(
			'../../worker/services/ci/cloudflareCiService'
		);

		const kv = createMockKV({
			'tenant:acme:webhook_policy': JSON.stringify({
				webhookSecret: 'acme-isolated-secret',
				allowedRepos: ['acme/web-app'],
				allowedActors: ['acme-bot'],
			}),
		});

		const deletedR2: string[] = [];
		const mockR2 = {
			list: async ({ prefix }: { prefix: string }) => ({
				objects: [{ key: `${prefix}run1.json` }],
			}),
			delete: async (keys: string[]) => {
				deletedR2.push(...keys);
			},
		} as unknown as R2Bucket;

		const env = {
			VibecoderStore: kv,
			CI_STORAGE: mockR2,
			GITHUB_WEBHOOK_SECRET: 'global-fallback-secret',
		} as unknown as Env;

		const acmePolicy = await resolveTenantWebhookPolicy(env, 'acme');
		expect(acmePolicy.source).toBe('tenant-kv');
		expect(acmePolicy.webhookSecret).toBe('acme-isolated-secret');
		expect(acmePolicy.allowedRepos).toEqual(['acme/web-app']);

		const otherPolicy = await resolveTenantWebhookPolicy(env, 'other-org', 'other-org/repo');
		expect(otherPolicy.source).toBe('missing-tenant-policy');
		expect(otherPolicy.webhookSecret).toBeUndefined();

		const purge = await purgeTenantCiData(env, 'acme');
		expect(purge.deletedR2Objects).toBe(2);
		expect(purge.deletedKvKeys).toBe(1);
		expect(deletedR2).toEqual(['ci-artifacts/acme/run1.json', 'ci-cache/acme/run1.json']);
	});

	it('12. Resolves compatible package manager versions and rejects unapproved versions', () => {
		const bunV2 = resolveRepoPipelineProfile(
			JSON.stringify({ scripts: { typecheck: 'tsc --noEmit', test: 'bun test', build: 'bun build' } }),
			['bun.lock'],
			{ bunLockfileVersion: 2 }
		);
		expect(bunV2.packageManager).toBe('bun');
		expect(bunV2.packageManagerVersion).toBe('1.4.5');
		expect(bunV2.installCommand).toBe('bun install --frozen-lockfile');

		const pinnedPnpm = resolveRepoPipelineProfile(
			JSON.stringify({ packageManager: 'pnpm@9.15.0', scripts: { test: 'pnpm test' } }),
			['pnpm-lock.yaml']
		);
		expect(pinnedPnpm.packageManager).toBe('pnpm');
		expect(pinnedPnpm.packageManagerVersion).toBe('9.15.0');

		expect(() =>
			resolveRepoPipelineProfile(
				JSON.stringify({ packageManager: 'bun@0.5.0', scripts: { test: 'bun test' } }),
				['bun.lock']
			)
		).toThrow(/Unsupported package manager version/);
	});

	it('13. Enforces strongly-consistent DO revocation even when KV still serves stale policy', async () => {
		const revokedSet = new Set<string>();
		const staleKv = {
			get: async (key: string) =>
				key === 'tenant:stale-tenant:webhook_policy'
					? JSON.stringify({ webhookSecret: 'stale-secret', allowedRepos: ['stale-tenant/app'] })
					: null,
			delete: async () => {},
		} as unknown as KVNamespace;

		const mockDo = {
			getByName: (name: string) => ({
				setTenantRevoked: async (revoked: boolean) => {
					if (revoked) revokedSet.add(name);
					else revokedSet.delete(name);
					return { revoked, updatedAt: Date.now() };
				},
				isTenantRevoked: async () => revokedSet.has(name),
			}),
		};

		const env = {
			VibecoderStore: staleKv,
			DORateLimitStore: mockDo,
			CI_STORAGE: {
				list: async () => ({ objects: [], truncated: false }),
				delete: async () => {},
			} as unknown as R2Bucket,
			GITHUB_WEBHOOK_SECRET: 'global-secret',
		} as unknown as Env;

		const beforePurge = await resolveTenantWebhookPolicy(env, 'stale-tenant', 'stale-tenant/app');
		expect(beforePurge.source).toBe('tenant-kv');
		expect(beforePurge.webhookSecret).toBe('stale-secret');

		await purgeTenantCiData(env, 'stale-tenant');

		// Even though staleKv.get still returns the cached policy, DO revocation blocks it immediately
		const afterPurge = await resolveTenantWebhookPolicy(env, 'stale-tenant', 'stale-tenant/app');
		expect(afterPurge.source).toBe('revoked');
		expect(afterPurge.webhookSecret).toBeUndefined();
	});

	it('14. Generates unique sandbox IDs within 63-character limit for long tenant/run IDs', () => {
		const shortId = 'ci-acme-123-abc';
		expect(buildSandboxInstanceId(shortId)).toBe(shortId);

		const longA = 'ci-extremely-long-enterprise-tenant-identifier-001-1796436854705-aaaaaa';
		const longB = 'ci-extremely-long-enterprise-tenant-identifier-001-1796436854705-bbbbbb';
		const sbA = buildSandboxInstanceId(longA);
		const sbB = buildSandboxInstanceId(longB);
		expect(sbA.length).toBeLessThanOrEqual(63);
		expect(sbB.length).toBeLessThanOrEqual(63);
		expect(sbA).not.toBe(sbB);
	});

	it('15. Fails closed if CI_STORAGE is missing without falling back to TEMPLATES_BUCKET', async () => {
		let templatesTouched = false;
		const mockTemplatesR2 = {
			list: async () => {
				templatesTouched = true;
				return { objects: [], truncated: false };
			},
			delete: async () => {
				templatesTouched = true;
			},
		} as unknown as R2Bucket;

		const env = {
			TEMPLATES_BUCKET: mockTemplatesR2,
			VibecoderStore: createMockKV({}),
		} as unknown as Env;

		await expect(purgeTenantCiData(env, 'acme')).rejects.toThrow(/CI_STORAGE binding is not configured/);
		expect(templatesTouched).toBe(false);
	});
});
