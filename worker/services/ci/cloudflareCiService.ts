/**
 * Cloudflare CI (@cloudflare/ci compatible) Pre-PR Verification Engine for VibeSDK.
 * Reuses UserAppSandboxService, SpendControlBudgetService, and DORateLimitStore
 * while adhering strictly to the Always Available, Zero Idle Compute Standard.
 */
import { createLogger } from '../../logger';
import { SpendControlBudgetService } from '../spend-control/budgetService';

const logger = createLogger('CloudflareCiService');

export type AuthorizedCiPipeline = 'verify' | 'test-only' | 'build-and-test';

export const AUTHORIZED_CI_PIPELINES: Record<
	AuthorizedCiPipeline,
	Array<{ name: string; command: string; timeoutMs: number }>
> = {
	'test-only': [{ name: 'test', command: 'bun test', timeoutMs: 60000 }],
	verify: [
		{ name: 'typecheck', command: 'bun run typecheck', timeoutMs: 60000 },
		{ name: 'test', command: 'bun test', timeoutMs: 60000 },
	],
	'build-and-test': [
		{ name: 'typecheck', command: 'bun run typecheck', timeoutMs: 60000 },
		{ name: 'test', command: 'bun test', timeoutMs: 60000 },
		{ name: 'build', command: 'bun run build', timeoutMs: 90000 },
	],
};

export interface VibeCiWorkflowParams {
	runId: string;
	tenantId: string;
	repository: string;
	branch: string;
	commitSha: string;
	pipeline: AuthorizedCiPipeline;
	reservationId: string;
	maxCostUsd: number;
	cacheKey?: string;
}

export interface RepoPipelineProfile {
	packageManager: 'npm' | 'pnpm' | 'yarn' | 'bun';
	packageManagerVersion: string | null;
	lockfile: string | null;
	installCommand: string;
	resolvedScripts: {
		typecheck: string | null;
		test: string | null;
		build: string | null;
	};
}

export const APPROVED_PACKAGE_MANAGER_VERSIONS: Record<
	RepoPipelineProfile['packageManager'],
	{ default: string; supported: string[] }
> = {
	bun: {
		default: '1.3.12',
		supported: ['1.3.12', '1.4.0', '1.4.1', '1.4.2', '1.4.3', '1.4.4', '1.4.5'],
	},
	npm: {
		default: '10.9.9',
		supported: ['10.8.2', '10.9.2', '10.9.9', '11.0.0'],
	},
	pnpm: {
		default: '9.15.0',
		supported: ['9.12.0', '9.15.0', '10.0.0'],
	},
	yarn: {
		default: '1.22.22',
		supported: ['1.22.22', '4.5.0', '4.6.0'],
	},
};

/**
 * Inspect repository package.json and lockfiles to produce a repository-aware,
 * lockfile-preserving CI execution profile without trusting arbitrary webhook payloads.
 */
export function resolveRepoPipelineProfile(
	packageJsonText: string,
	presentLockfiles: string[],
	lockfileMetadata?: { bunLockfileVersion?: number | null }
): RepoPipelineProfile {
	let parsedPkg: {
		scripts?: Record<string, string>;
		packageManager?: string;
		engines?: Record<string, string>;
	} = {};
	try {
		parsedPkg = JSON.parse(packageJsonText) as typeof parsedPkg;
	} catch {
		parsedPkg = {};
	}
	const scripts = parsedPkg.scripts || {};

	let packageManager: RepoPipelineProfile['packageManager'] = 'bun';
	let packageManagerVersion: string | null = null;
	let lockfile: string | null = null;
	let installCommand = 'bun install';

	if (presentLockfiles.length > 1) {
		throw new Error(
			`Ambiguous package manager configuration: multiple lockfiles detected (${presentLockfiles.join(', ')}).`
		);
	}

	if (presentLockfiles.includes('package-lock.json')) {
		packageManager = 'npm';
		lockfile = 'package-lock.json';
		installCommand = 'npm ci';
	} else if (presentLockfiles.includes('pnpm-lock.yaml')) {
		packageManager = 'pnpm';
		lockfile = 'pnpm-lock.yaml';
		installCommand = 'corepack pnpm install --frozen-lockfile';
	} else if (presentLockfiles.includes('yarn.lock')) {
		packageManager = 'yarn';
		lockfile = 'yarn.lock';
		installCommand = 'yarn install --frozen-lockfile';
	} else if (presentLockfiles.includes('bun.lock')) {
		packageManager = 'bun';
		lockfile = 'bun.lock';
		installCommand = 'bun install --frozen-lockfile';
	} else if (presentLockfiles.includes('bun.lockb')) {
		packageManager = 'bun';
		lockfile = 'bun.lockb';
		installCommand = 'bun install --frozen-lockfile';
	}

	// Validate package.json "packageManager" field for conflicts and approved version policy
	if (parsedPkg.packageManager) {
		const pmMatch = parsedPkg.packageManager.trim().match(/^(npm|pnpm|yarn|bun)@(\d+\.\d+\.\d+)$/);
		if (!pmMatch) {
			const declaredPm = parsedPkg.packageManager.split('@')[0];
			if (lockfile && declaredPm && declaredPm !== packageManager) {
				throw new Error(
					`Conflicting package manager configuration: packageManager="${parsedPkg.packageManager}" conflicts with lockfile "${lockfile}".`
				);
			}
			throw new Error(
				`Unsupported package manager configuration: packageManager="${parsedPkg.packageManager}" is invalid or unpinned.`
			);
		}
		const [, declaredPm, declaredVersion] = pmMatch;
		if (lockfile && declaredPm !== packageManager) {
			throw new Error(
				`Conflicting package manager configuration: packageManager="${parsedPkg.packageManager}" conflicts with lockfile "${lockfile}".`
			);
		}
		if (!lockfile) {
			packageManager = declaredPm as RepoPipelineProfile['packageManager'];
		}
		const policy = APPROVED_PACKAGE_MANAGER_VERSIONS[packageManager];
		if (!policy.supported.includes(declaredVersion)) {
			throw new Error(
				`Unsupported package manager version: ${declaredPm}@${declaredVersion} is not permitted by runtime policy (supported: ${policy.supported.join(', ')}).`
			);
		}
		packageManagerVersion = declaredVersion;
	} else if (packageManager === 'bun') {
		if (lockfileMetadata?.bunLockfileVersion === 2 || (parsedPkg.engines?.bun && /1\.4/.test(parsedPkg.engines.bun))) {
			packageManagerVersion = '1.4.5';
		} else if (lockfileMetadata?.bunLockfileVersion && lockfileMetadata.bunLockfileVersion > 2) {
			throw new Error(
				`Unsupported bun.lock lockfileVersion=${lockfileMetadata.bunLockfileVersion}: no approved runtime policy.`
			);
		}
	}

	const runScript = (name: string) =>
		packageManager === 'npm' ? `npm run ${name}` : `${packageManager} run ${name}`;

	return {
		packageManager,
		packageManagerVersion,
		lockfile,
		installCommand,
		resolvedScripts: {
			typecheck: scripts.typecheck
				? runScript('typecheck')
				: scripts['type-check']
					? runScript('type-check')
					: null,
			test: scripts.test ? runScript('test') : null,
			build: scripts.build ? runScript('build') : null,
		},
	};
}

export interface CiStepSpec {
	name: string;
	command: string;
	timeoutMs?: number;
	maxRetries?: number;
}

export interface CiRunRequest {
	tenantId: string;
	repository: string;
	branch: string;
	commitSha: string;
	steps: CiStepSpec[];
	maxCostUsd?: number;
	cacheKey?: string;
	signal?: AbortSignal;
}

export interface CiStepResult {
	name: string;
	command: string;
	success: boolean;
	exitCode: number;
	output: string;
	attempts: number;
	durationMs: number;
}

export interface CiRunResult {
	success: boolean;
	runId: string;
	tenantId: string;
	repository: string;
	branch: string;
	commitSha: string;
	cancelled: boolean;
	budgetReservationId?: string;
	settledCostUsd?: number;
	cacheHit: boolean;
	steps: CiStepResult[];
	cleanedUp: boolean;
	error?: string;
}

export interface SandboxExecutor {
	executeCommands(
		instanceId: string,
		commands: string[],
		timeoutMs?: number
	): Promise<{
		success: boolean;
		results: Array<{ command: string; success: boolean; output: string; exitCode: number }>;
	}>;
	destroyInstance?(instanceId: string): Promise<void>;
}

export interface TenantWebhookPolicy {
	webhookSecret: string;
	allowedRepos?: string[];
	allowedActors?: string[];
	revoked?: boolean;
}

/**
 * Strongly-consistent tenant revocation check via DORateLimitStore.
 * Eliminates Cloudflare KV eventual-consistency windows on revocation/deletion.
 */
export async function isTenantRevoked(env: Env, tenantId?: string | null): Promise<boolean> {
	const normalized = tenantId?.trim().toLowerCase();
	if (!normalized) return false;
	const doStore = (env as unknown as { DORateLimitStore?: { getByName: (name: string) => any } })
		.DORateLimitStore;
	if (!doStore) return false;
	try {
		const stub = doStore.getByName(`spend:${normalized}`);
		return Boolean(await stub.isTenantRevoked());
	} catch {
		return false;
	}
}

/**
 * Build a deterministic, collision-resistant Cloudflare Sandbox ID within the 1-63 char limit.
 */
export function buildSandboxInstanceId(runId: string): string {
	if (runId.length <= 63) {
		return runId;
	}
	let h1 = 0x811c9dc5;
	let h2 = 0x9e3779b9;
	for (let i = 0; i < runId.length; i++) {
		const c = runId.charCodeAt(i);
		h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
		h2 = Math.imul(h2 ^ c, 0x85ebca6b) >>> 0;
	}
	const suffix = `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(4, '0').slice(0, 4)}`;
	return `${runId.slice(0, 50)}-${suffix}`;
}

/**
 * Resolve tenant-specific webhook credentials and allowlists from KV (`tenant:{tenantId}:webhook_policy`),
 * guarded by strongly-consistent DO revocation state.
 * Never falls back to global credentials for unregistered, invalid, or revoked commercial tenants.
 */
export async function resolveTenantWebhookPolicy(
	env: Env,
	tenantId?: string | null,
	repository?: string | null
): Promise<{
	webhookSecret: string | undefined;
	allowedRepos: string[] | null;
	allowedActors: string[] | null;
	source: 'tenant-kv' | 'global-env' | 'revoked' | 'missing-tenant-policy';
}> {
	const normalizedTenant = tenantId?.trim().toLowerCase();
	if (normalizedTenant && (await isTenantRevoked(env, normalizedTenant))) {
		return {
			webhookSecret: undefined,
			allowedRepos: [],
			allowedActors: [],
			source: 'revoked',
		};
	}

	const kv = (env as unknown as { VibecoderStore?: KVNamespace }).VibecoderStore;
	if (kv && normalizedTenant) {
		const raw = await kv.get(`tenant:${normalizedTenant}:webhook_policy`);
		if (raw) {
			try {
				const parsed = JSON.parse(raw) as TenantWebhookPolicy;
				if (parsed.revoked || !parsed.webhookSecret?.trim()) {
					return {
						webhookSecret: undefined,
						allowedRepos: [],
						allowedActors: [],
						source: 'revoked',
					};
				}
				return {
					webhookSecret: parsed.webhookSecret.trim(),
					allowedRepos: parsed.allowedRepos?.map((r) => r.trim().toLowerCase()) ?? null,
					allowedActors: parsed.allowedActors?.map((a) => a.trim().toLowerCase()) ?? null,
					source: 'tenant-kv',
				};
			} catch {
				// Malformed policy fails closed
				return { webhookSecret: undefined, allowedRepos: [], allowedActors: [], source: 'tenant-kv' };
			}
		}
	}

	const envRec = env as unknown as Record<string, string | undefined>;
	const globalRepos = envRec.ALLOWED_GITHUB_REPOS?.trim()
		? envRec.ALLOWED_GITHUB_REPOS.split(',').map((r) => r.trim().toLowerCase())
		: null;
	const globalActors = envRec.ALLOWED_GITHUB_ACTORS?.trim()
		? envRec.ALLOWED_GITHUB_ACTORS.split(',').map((a) => a.trim().toLowerCase())
		: null;

	// If KV is bound and a tenant/repo is specified that is NOT in the explicit global pilot allowlist,
	// fail closed with no fallback to global credentials.
	if (kv && normalizedTenant) {
		const repoLower = repository?.trim().toLowerCase();
		const isPilotRepo = repoLower && globalRepos ? globalRepos.includes(repoLower) : false;
		if (!isPilotRepo) {
			return {
				webhookSecret: undefined,
				allowedRepos: [],
				allowedActors: [],
				source: 'missing-tenant-policy',
			};
		}
	}

	return {
		webhookSecret: envRec.GITHUB_WEBHOOK_SECRET,
		allowedRepos: globalRepos,
		allowedActors: globalActors,
		source: 'global-env',
	};
}

/**
 * Purge tenant CI artifacts, dependency caches, and webhook policy on customer offboarding,
 * and mark the tenant revoked in strongly-consistent DO storage to prevent KV stale reads
 * or in-flight workflows from recreating deleted tenant data.
 */
export async function purgeTenantCiData(
	env: Env,
	tenantId: string
): Promise<{ deletedR2Objects: number; deletedKvKeys: number; revokedInDo: boolean }> {
	const normalized = tenantId.trim().toLowerCase();
	let deletedR2Objects = 0;
	let deletedKvKeys = 0;
	let revokedInDo = false;

	const doStore = (env as unknown as { DORateLimitStore?: { getByName: (name: string) => any } })
		.DORateLimitStore;
	if (doStore && normalized) {
		const stub = doStore.getByName(`spend:${normalized}`);
		await stub.setTenantRevoked(true);
		revokedInDo = true;
	}

	const r2 = (env as unknown as { CI_STORAGE?: R2Bucket }).CI_STORAGE;
	if (!r2) {
		throw new Error('CI_STORAGE binding is not configured; refusing to fall back to TEMPLATES_BUCKET.');
	}
	const prefixes = Array.from(
			new Set([
				`ci-artifacts/${normalized}/`,
				`ci-cache/${normalized}/`,
				`ci-artifacts/${tenantId.trim()}/`,
				`ci-cache/${tenantId.trim()}/`,
			])
		);
		for (const prefix of prefixes) {
			let cursor: string | undefined;
			do {
				const listed = await r2.list({ prefix, cursor });
				if (listed.objects.length > 0) {
					await r2.delete(listed.objects.map((o) => o.key));
					deletedR2Objects += listed.objects.length;
				}
				cursor = listed.truncated ? listed.cursor : undefined;
			} while (cursor);
		}

	const kv = (env as unknown as { VibecoderStore?: KVNamespace }).VibecoderStore;
	if (kv && normalized) {
		await kv.delete(`tenant:${normalized}:webhook_policy`);
		deletedKvKeys++;
	}

	return { deletedR2Objects, deletedKvKeys, revokedInDo };
}

export class CloudflareCiService {
	private static readonly DEFAULT_MAX_COST_USD = 0.25;
	private static readonly DEFAULT_STEP_RETRIES = 1;

	/**
	 * Execute a durable, budget-enforced pre-PR CI pipeline in an isolated tenant sandbox.
	 */
	static async runPipeline(
		env: Env,
		req: CiRunRequest,
		sandbox: SandboxExecutor
	): Promise<CiRunResult> {
		const runId = `ci_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
		const maxCost = req.maxCostUsd ?? CloudflareCiService.DEFAULT_MAX_COST_USD;

		if (!req.tenantId?.trim() || !req.repository?.trim()) {
			return {
				success: false,
				runId,
				tenantId: req.tenantId || '',
				repository: req.repository || '',
				branch: req.branch,
				commitSha: req.commitSha,
				cancelled: false,
				cacheHit: false,
				steps: [],
				cleanedUp: true,
				error: 'Tenant ID and repository are required for isolated CI execution',
			};
		}

		// 1. Spend Control Pack: Atomic budget reservation
		const reservation = await SpendControlBudgetService.reserveBudget(env, {
			tenantId: req.tenantId,
			taskId: runId,
			maxCostUsd: maxCost,
		});

		if (!reservation.success) {
			logger.warn('Cloudflare CI run rejected by SpendControlBudgetService', {
				tenantId: req.tenantId,
				runId,
				error: reservation.error,
			});
			return {
				success: false,
				runId,
				tenantId: req.tenantId,
				repository: req.repository,
				branch: req.branch,
				commitSha: req.commitSha,
				cancelled: false,
				cacheHit: false,
				steps: [],
				cleanedUp: true,
				error: reservation.error || 'Spend control budget exceeded',
			};
		}

		// Tenant-scoped sandbox instance (no shared default fallback)
		const instanceId = `ci-${req.tenantId}-${runId}`;
		const stepResults: CiStepResult[] = [];
		let allPassed = true;
		let cancelled = false;
		let cacheHit = false;
		let cleanedUp = false;

		// Check dependency cache in KV if cacheKey provided
		const kv = (env as unknown as { VibecoderStore?: KVNamespace }).VibecoderStore;
		if (req.cacheKey && kv) {
			const cached = await kv.get(`ci:cache:${req.tenantId}:${req.cacheKey}`);
			if (cached) {
				cacheHit = true;
			}
		}

		try {
			for (const step of req.steps) {
				if (req.signal?.aborted) {
					cancelled = true;
					allPassed = false;
					break;
				}

				const maxAttempts = 1 + (step.maxRetries ?? CloudflareCiService.DEFAULT_STEP_RETRIES);
				let attempts = 0;
				let stepPassed = false;
				let lastOutput = '';
				let lastExitCode = 1;
				const stepStart = Date.now();

				while (attempts < maxAttempts) {
					if (req.signal?.aborted) {
						cancelled = true;
						break;
					}
					attempts++;
					const execRes = await sandbox.executeCommands(
						instanceId,
						[step.command],
						step.timeoutMs ?? 60000
					);
					const first = execRes.results[0];
					lastOutput = first?.output ?? '';
					lastExitCode = first?.exitCode ?? (execRes.success ? 0 : 1);
					if (execRes.success && lastExitCode === 0) {
						stepPassed = true;
						break;
					}
				}

				stepResults.push({
					name: step.name,
					command: step.command,
					success: stepPassed,
					exitCode: lastExitCode,
					output: lastOutput,
					attempts,
					durationMs: Date.now() - stepStart,
				});

				if (!stepPassed || cancelled) {
					allPassed = false;
					break;
				}
			}

			// Store dependency cache on successful run
			if (allPassed && req.cacheKey && kv && !cacheHit) {
				await kv.put(`ci:cache:${req.tenantId}:${req.cacheKey}`, new Date().toISOString(), {
					expirationTtl: 86400,
				});
			}
		} finally {
			// Mandatory Zero Idle Compute cleanup
			if (sandbox.destroyInstance) {
				await sandbox.destroyInstance(instanceId);
			}
			cleanedUp = true;

			// Settle actual cost (0.01 USD per executed step, 0 if cancelled before execution)
			const actualCost = Math.min(maxCost, stepResults.length * 0.01);
			await SpendControlBudgetService.settleBudget(env, {
				tenantId: req.tenantId,
				reservationId: reservation.reservationId,
				actualCostUsd: actualCost,
			});
		}

		return {
			success: allPassed && !cancelled,
			runId,
			tenantId: req.tenantId,
			repository: req.repository,
			branch: req.branch,
			commitSha: req.commitSha,
			cancelled,
			budgetReservationId: reservation.reservationId,
			settledCostUsd: Math.min(maxCost, stepResults.length * 0.01),
			cacheHit,
			steps: stepResults,
			cleanedUp,
		};
	}
}
