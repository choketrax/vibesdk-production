/**
 * Durable Cloudflare Workflow for VibeSDK Pre-PR CI Verification.
 * Integrates @cloudflare/ci contracts with VibeSDK's Sandbox, R2, and SpendControlBudgetService.
 * Strictly adheres to the Always Available, Zero Idle Compute Standard.
 */
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';
import { getSandbox } from '@cloudflare/sandbox';
import { SpendControlBudgetService } from '../services/spend-control/budgetService';
import {
	AUTHORIZED_CI_PIPELINES,
	type AuthorizedCiPipeline,
	type VibeCiWorkflowParams,
} from '../services/ci/cloudflareCiService';
import { createLogger } from '../logger';

export { AUTHORIZED_CI_PIPELINES, type AuthorizedCiPipeline, type VibeCiWorkflowParams };

const logger = createLogger('CIWorkflow');

export interface VibeCiStepOutcome {
	name: string;
	success: boolean;
	exitCode: number;
	stdout: string;
	stderr: string;
	durationMs: number;
}

export interface VibeCiWorkflowOutput {
	runId: string;
	success: boolean;
	tenantId: string;
	repository: string;
	commitSha: string;
	pipeline: AuthorizedCiPipeline;
	cacheRestored: boolean;
	steps: VibeCiStepOutcome[];
	artifactKey?: string;
	artifactSha256?: string;
	settledCostUsd: number;
	cleanedUp: boolean;
	ciResult: { conclusion: 'success' | 'failure'; durationMs: number };
}

async function execInSandbox(
	sandboxBinding: any,
	instanceId: string,
	command: string,
	timeoutMs: number
): Promise<{ success: boolean; exitCode: number; stdout: string; stderr: string; durationMs: number }> {
	const sb = getSandbox(sandboxBinding, instanceId);
	const start = Date.now();
	try {
		const res = await sb.exec(command, { timeout: timeoutMs });
		return {
			success: res.success && res.exitCode === 0,
			exitCode: res.exitCode,
			stdout: res.stdout || '',
			stderr: res.stderr || '',
			durationMs: res.duration ?? Date.now() - start,
		};
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		const exitMatch = msg.match(/shell exited \(exit code:\s*(\d+)\)/);
		const code = exitMatch ? parseInt(exitMatch[1], 10) : msg.includes('timeout') ? 124 : 1;
		return {
			success: code === 0,
			exitCode: code,
			stdout: '',
			stderr: msg,
			durationMs: Date.now() - start,
		};
	}
}

export class CIWorkflow extends WorkflowEntrypoint<Env, VibeCiWorkflowParams> {
	async run(event: WorkflowEvent<VibeCiWorkflowParams>, step: WorkflowStep): Promise<VibeCiWorkflowOutput> {
		const params = event.payload;
		const instanceId = `ci-${params.tenantId}-${params.runId}`;
		const sandboxBinding = (this.env as unknown as { Sandbox?: any }).Sandbox;
		const r2 = (this.env as unknown as { TEMPLATES_BUCKET?: R2Bucket }).TEMPLATES_BUCKET;

		const stepOutcomes: VibeCiStepOutcome[] = [];
		let cacheRestored = false;
		let allPassed = true;
		let artifactKey: string | undefined;
		let artifactSha256: string | undefined;

		try {
			// Step 1: Checkout repository at exact commit + restore/populate R2 dependency snapshot
			const prep = await step.do(
				'checkout-and-restore-deps',
				{ retries: { limit: 1, delay: '2 seconds', backoff: 'constant' }, timeout: '2 minutes' },
				async () => {
					const cloneCmd = [
						`rm -rf /tmp/ci-repo && mkdir -p /tmp/ci-repo`,
						`git clone --depth 1 https://github.com/${params.repository}.git /tmp/ci-repo`,
						`cd /tmp/ci-repo`,
						params.commitSha && params.commitSha !== 'HEAD'
							? `(git checkout ${params.commitSha} 2>/dev/null || (git fetch --depth 1 origin ${params.commitSha} && git checkout FETCH_HEAD))`
							: `true`,
					].join(' && ');

					const cloneRes = await execInSandbox(sandboxBinding, instanceId, cloneCmd, 60000);
					if (!cloneRes.success) {
						return {
							success: false,
							cacheRestored: false,
							step: { name: 'checkout', ...cloneRes },
						};
					}

					// Check R2 dependency snapshot cache
					let restored = false;
					if (r2 && params.cacheKey) {
						const cacheObjKey = `ci-cache/${params.tenantId}/${params.cacheKey}.tar.gz.b64`;
						const cached = await r2.get(cacheObjKey);
						if (cached) {
							const b64 = await cached.text();
							const sb = getSandbox(sandboxBinding, instanceId);
							await sb.writeFile('/tmp/deps-cache.b64', b64);
							const untarRes = await execInSandbox(
								sandboxBinding,
								instanceId,
								'cd /tmp/ci-repo && base64 -d /tmp/deps-cache.b64 | tar -xzf - && rm -f /tmp/deps-cache.b64',
								30000
							);
							if (untarRes.success) {
								restored = true;
							}
						}
					}

					if (!restored) {
						const installRes = await execInSandbox(
							sandboxBinding,
							instanceId,
							'cd /tmp/ci-repo && bun install',
							60000
						);
						if (!installRes.success) {
							return {
								success: false,
								cacheRestored: false,
								step: { name: 'install', ...installRes },
							};
						}
						// Save dependency snapshot to R2 if cacheKey provided
						if (r2 && params.cacheKey) {
							const packRes = await execInSandbox(
								sandboxBinding,
								instanceId,
								'cd /tmp/ci-repo && [ -d node_modules ] && tar -czf - node_modules | base64 -w 0 > /tmp/deps-pack.b64',
								30000
							);
							if (packRes.success) {
								const sb = getSandbox(sandboxBinding, instanceId);
								const packed = await sb.readFile('/tmp/deps-pack.b64');
								if (packed?.content) {
									const cacheObjKey = `ci-cache/${params.tenantId}/${params.cacheKey}.tar.gz.b64`;
									await r2.put(cacheObjKey, packed.content);
								}
							}
						}
						return {
							success: true,
							cacheRestored: false,
							step: { name: 'install', ...installRes },
						};
					}

					return {
						success: true,
						cacheRestored: true,
						step: { name: 'restore-cache', ...cloneRes },
					};
				}
			);

			cacheRestored = prep.cacheRestored;
			stepOutcomes.push(prep.step);
			if (!prep.success) {
				allPassed = false;
			}

			// Step 2: Execute authorized pipeline steps durably
			if (allPassed) {
				const pipelineSteps = AUTHORIZED_CI_PIPELINES[params.pipeline] || AUTHORIZED_CI_PIPELINES.verify;
				for (const pStep of pipelineSteps) {
					const stepRes = await step.do(
						`run-${pStep.name}`,
						{ retries: { limit: 1, delay: '2 seconds', backoff: 'constant' }, timeout: '3 minutes' },
						async () => {
							const res = await execInSandbox(
								sandboxBinding,
								instanceId,
								`cd /tmp/ci-repo && ${pStep.command}`,
								pStep.timeoutMs
							);
							return { name: pStep.name, ...res };
						}
					);
					stepOutcomes.push(stepRes);
					if (!stepRes.success) {
						allPassed = false;
						break;
					}
				}
			}

			// Step 3: Retain execution report artifact in R2 with SHA-256 digest
			if (r2) {
				const artifactMeta = await step.do('retain-artifact', async () => {
					const reportPayload = JSON.stringify(
						{
							runId: params.runId,
							tenantId: params.tenantId,
							repository: params.repository,
							commitSha: params.commitSha,
							pipeline: params.pipeline,
							success: allPassed,
							cacheRestored,
							steps: stepOutcomes,
							timestamp: new Date().toISOString(),
						},
						null,
						2
					);
					const digestBuf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(reportPayload));
					const digestHex = Array.from(new Uint8Array(digestBuf))
						.map((b) => b.toString(16).padStart(2, '0'))
						.join('');
					const key = `ci-artifacts/${params.tenantId}/${params.runId}/report.json`;
					await r2.put(key, reportPayload, {
						httpMetadata: { contentType: 'application/json' },
						customMetadata: { sha256: digestHex },
					});
					return { key, digestHex };
				});
				artifactKey = artifactMeta.key;
				artifactSha256 = artifactMeta.digestHex;
			}
		} finally {
			// Step 4: Mandatory sandbox destruction & idempotent budget settlement
			await step.do('cleanup-and-settle', async () => {
				if (sandboxBinding) {
					try {
						await getSandbox(sandboxBinding, instanceId).destroy();
					} catch (e) {
						logger.warn('Sandbox destroy warning during cleanup', { instanceId, error: String(e) });
					}
				}
				const actualCost = Math.min(params.maxCostUsd, Math.max(0.01, stepOutcomes.length * 0.01));
				await SpendControlBudgetService.settleBudget(this.env, {
					tenantId: params.tenantId,
					reservationId: params.reservationId,
					actualCostUsd: actualCost,
				});
			});
		}

		const settledCostUsd = Math.min(params.maxCostUsd, Math.max(0.01, stepOutcomes.length * 0.01));
		return {
			runId: params.runId,
			success: allPassed,
			tenantId: params.tenantId,
			repository: params.repository,
			commitSha: params.commitSha,
			pipeline: params.pipeline,
			cacheRestored,
			steps: stepOutcomes,
			artifactKey,
			artifactSha256,
			settledCostUsd,
			cleanedUp: true,
			ciResult: {
				conclusion: allPassed ? 'success' : 'failure',
				durationMs: stepOutcomes.reduce((sum, s) => sum + s.durationMs, 0),
			},
		};
	}
}
