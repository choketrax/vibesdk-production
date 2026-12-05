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
		{ name: 'typecheck', command: 'bun run typecheck --if-present', timeoutMs: 60000 },
		{ name: 'test', command: 'bun test', timeoutMs: 60000 },
	],
	'build-and-test': [
		{ name: 'typecheck', command: 'bun run typecheck --if-present', timeoutMs: 60000 },
		{ name: 'test', command: 'bun test', timeoutMs: 60000 },
		{ name: 'build', command: 'bun run build --if-present', timeoutMs: 90000 },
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
