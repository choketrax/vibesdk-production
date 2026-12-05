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
	buildSandboxInstanceId,
	isTenantRevoked,
	resolveRepoPipelineProfile,
	type AuthorizedCiPipeline,
	type RepoPipelineProfile,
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
		const instanceId = buildSandboxInstanceId(params.runId);
		const sandboxBinding = (this.env as unknown as { Sandbox?: any }).Sandbox;
		const r2 = (this.env as unknown as { CI_STORAGE?: R2Bucket }).CI_STORAGE;
		if (!r2) {
			await SpendControlBudgetService.settleBudget(this.env, {
				tenantId: params.tenantId,
				reservationId: params.reservationId,
				actualCostUsd: 0,
			});
			return {
				runId: params.runId,
				success: false,
				tenantId: params.tenantId,
				repository: params.repository,
				commitSha: params.commitSha,
				pipeline: params.pipeline,
				cacheRestored: false,
				steps: [
					{
						name: 'ci-storage-policy',
						success: false,
						exitCode: 1,
						stdout: '',
						stderr: 'CI_STORAGE binding is not configured; failing closed without TEMPLATES_BUCKET fallback.',
						durationMs: 0,
					},
				],
				settledCostUsd: 0,
				cleanedUp: true,
				ciResult: {
					conclusion: 'failure',
					durationMs: 0,
				},
			};
		}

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
						`cd /tmp`,
						`rm -rf /tmp/ci-repo && mkdir -p /tmp/ci-repo`,
						`GIT_TERMINAL_PROMPT=0 git clone --depth 1 https://github.com/${params.repository}.git /tmp/ci-repo`,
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
							repoProfile: null as RepoPipelineProfile | null,
							pmPrefix: '',
							lockfileHashBefore: null as string | null,
							steps: [{ name: 'checkout', ...cloneRes }],
						};
					}

					// Inspect package.json and lockfiles for repository-aware execution
					const detectRes = await execInSandbox(
						sandboxBinding,
						instanceId,
						'cd /tmp/ci-repo && for f in package-lock.json pnpm-lock.yaml yarn.lock bun.lock bun.lockb; do [ -f "$f" ] && echo "$f"; done',
						15000
					);
					const presentLockfiles = (detectRes.stdout || '')
						.split(/\r?\n/)
						.map((s) => s.trim())
						.filter(Boolean);

					const sb = getSandbox(sandboxBinding, instanceId);
					let pkgText = '{}';
					try {
						const pkgFile = await sb.readFile('/tmp/ci-repo/package.json');
						if (pkgFile?.content) pkgText = pkgFile.content;
					} catch {
						// Missing package.json handled via empty scripts (fail closed)
					}

					let bunLockfileVersion: number | null = null;
					if (presentLockfiles.includes('bun.lock')) {
						const lockHead = await execInSandbox(
							sandboxBinding,
							instanceId,
							'head -n 10 /tmp/ci-repo/bun.lock',
							10000
						);
						const m = (lockHead.stdout || '').match(/"lockfileVersion"\s*:\s*(\d+)/);
						if (m) bunLockfileVersion = Number(m[1]);
					}

					let repoProfile: RepoPipelineProfile;
					try {
						repoProfile = resolveRepoPipelineProfile(pkgText, presentLockfiles, {
							bunLockfileVersion,
						});
					} catch (cfgErr) {
						return {
							success: false,
							cacheRestored: false,
							repoProfile: null as RepoPipelineProfile | null,
							pmPrefix: '',
							lockfileHashBefore: null as string | null,
							steps: [
								{
									name: 'package-manager-policy',
									success: false,
									exitCode: 1,
									stdout: '',
									stderr: cfgErr instanceof Error ? cfgErr.message : String(cfgErr),
									durationMs: 0,
								},
							],
						};
					}

					// Provision & verify compatible package manager version before dependency installation
					let pmPrefix = '';
					let pmVerifyCmd = `${repoProfile.packageManager} --version`;
					if (repoProfile.packageManager === 'bun' && repoProfile.packageManagerVersion) {
						const ver = repoProfile.packageManagerVersion;
						pmVerifyCmd = [
							`CURRENT_VER=$(bun --version 2>/dev/null || echo "")`,
							`if [ "$CURRENT_VER" != "${ver}" ]; then curl -fsSL https://bun.sh/install | BUN_INSTALL=/tmp/ci-bun bash -s "bun-v${ver}" >/dev/null && export PATH="/tmp/ci-bun/bin:$PATH"; fi`,
							`ACTUAL_VER=$(bun --version)`,
							`echo "bun@$ACTUAL_VER"`,
							`[ "$ACTUAL_VER" = "${ver}" ]`,
						].join(' && ');
					} else if (
						(repoProfile.packageManager === 'pnpm' || repoProfile.packageManager === 'yarn') &&
						repoProfile.packageManagerVersion
					) {
						const ver = repoProfile.packageManagerVersion;
						pmVerifyCmd = `corepack prepare ${repoProfile.packageManager}@${ver} --activate && ${repoProfile.packageManager} --version`;
					}

					const pmVerifyRes = await execInSandbox(sandboxBinding, instanceId, pmVerifyCmd, 60000);
					if (repoProfile.packageManager === 'bun' && repoProfile.packageManagerVersion) {
						pmPrefix = 'export PATH="/tmp/ci-bun/bin:$PATH" && ';
					}
					const pmVerifyStep: VibeCiStepOutcome = {
						name: 'verify-package-manager',
						...pmVerifyRes,
					};
					if (!pmVerifyRes.success) {
						return {
							success: false,
							cacheRestored: false,
							repoProfile,
							pmPrefix,
							lockfileHashBefore: null as string | null,
							steps: [pmVerifyStep],
						};
					}

					let lockfileHashBefore: string | null = null;
					if (repoProfile.lockfile) {
						const hashRes = await execInSandbox(
							sandboxBinding,
							instanceId,
							`cd /tmp/ci-repo && sha256sum "${repoProfile.lockfile}" | awk '{print $1}'`,
							10000
						);
						if (hashRes.success) {
							lockfileHashBefore = (hashRes.stdout || '').trim();
						}
					}

					// Check R2 dependency snapshot cache
					let restored = false;
					if (r2 && params.cacheKey) {
						const cacheObjKey = `ci-cache/${params.tenantId}/${params.cacheKey}.tar.gz.b64`;
						const cached = await r2.get(cacheObjKey);
						if (cached) {
							const b64 = await cached.text();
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
							`${pmPrefix}cd /tmp/ci-repo && ${repoProfile.installCommand}`,
							90000
						);
						if (!installRes.success) {
							return {
								success: false,
								cacheRestored: false,
								repoProfile,
								pmPrefix,
								lockfileHashBefore,
								steps: [pmVerifyStep, { name: 'install', ...installRes }],
							};
						}
						// Save dependency snapshot to R2 if cacheKey provided and tenant is not revoked
						if (r2 && params.cacheKey && !(await isTenantRevoked(this.env, params.tenantId))) {
							const packRes = await execInSandbox(
								sandboxBinding,
								instanceId,
								'cd /tmp/ci-repo && [ -d node_modules ] && tar -czf - node_modules | base64 -w 0 > /tmp/deps-pack.b64',
								30000
							);
							if (packRes.success) {
								const packed = await sb.readFile('/tmp/deps-pack.b64');
								if (packed?.content && !(await isTenantRevoked(this.env, params.tenantId))) {
									const cacheObjKey = `ci-cache/${params.tenantId}/${params.cacheKey}.tar.gz.b64`;
									await r2.put(cacheObjKey, packed.content);
									if (await isTenantRevoked(this.env, params.tenantId)) {
										await r2.delete(cacheObjKey);
									}
								}
							}
						}
						return {
							success: true,
							cacheRestored: false,
							repoProfile,
							pmPrefix,
							lockfileHashBefore,
							steps: [pmVerifyStep, { name: 'install', ...installRes }],
						};
					}

					return {
						success: true,
						cacheRestored: true,
						repoProfile,
						pmPrefix,
						lockfileHashBefore,
						steps: [pmVerifyStep, { name: 'restore-cache', ...cloneRes }],
					};
				}
			);

			cacheRestored = prep.cacheRestored;
			const repoProfile = prep.repoProfile;
			const pmPrefix = prep.pmPrefix || '';
			const lockfileHashBefore = prep.lockfileHashBefore;
			stepOutcomes.push(...prep.steps);
			if (!prep.success) {
				allPassed = false;
			}

			// Step 2: Execute authorized pipeline steps durably using repository-aware commands
			if (allPassed) {
				const pipelineSteps = AUTHORIZED_CI_PIPELINES[params.pipeline] || AUTHORIZED_CI_PIPELINES.verify;
				for (const pStep of pipelineSteps) {
					if (await isTenantRevoked(this.env, params.tenantId)) {
						stepOutcomes.push({
							name: 'tenant-revocation-guard',
							success: false,
							exitCode: 1,
							stdout: '',
							stderr: 'Tenant policy revoked or purged; execution aborted.',
							durationMs: 0,
						});
						allPassed = false;
						break;
					}
					const resolvedCmd =
						repoProfile?.resolvedScripts[pStep.name as keyof RepoPipelineProfile['resolvedScripts']] ??
						null;
					if (!resolvedCmd) {
						stepOutcomes.push({
							name: pStep.name,
							success: false,
							exitCode: 1,
							stdout: '',
							stderr: `Missing required script for stage '${pStep.name}' in package.json`,
							durationMs: 0,
						});
						allPassed = false;
						break;
					}

					const stepRes = await step.do(
						`run-${pStep.name}`,
						{ retries: { limit: 1, delay: '2 seconds', backoff: 'constant' }, timeout: '3 minutes' },
						async () => {
							const res = await execInSandbox(
								sandboxBinding,
								instanceId,
								`${pmPrefix}cd /tmp/ci-repo && ${resolvedCmd}`,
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

			// Step 2b: Verify lockfile integrity post-execution
			let lockfileHashAfter: string | null = null;
			if (allPassed && repoProfile?.lockfile && lockfileHashBefore) {
				const integrityRes = await step.do('verify-lockfile-integrity', async () => {
					const hashRes = await execInSandbox(
						sandboxBinding,
						instanceId,
						`cd /tmp/ci-repo && sha256sum "${repoProfile.lockfile}" | awk '{print $1}'`,
						10000
					);
					const afterHash = (hashRes.stdout || '').trim();
					const matches = Boolean(afterHash && afterHash === lockfileHashBefore);
					return {
						afterHash,
						step: {
							name: 'lockfile-integrity',
							success: matches,
							exitCode: matches ? 0 : 1,
							stdout: matches ? `Verified ${repoProfile.lockfile} sha256=${afterHash}` : '',
							stderr: matches
								? ''
								: `Lockfile integrity violation: ${repoProfile.lockfile} changed (${lockfileHashBefore} -> ${afterHash})`,
							durationMs: hashRes.durationMs,
						},
					};
				});
				lockfileHashAfter = integrityRes.afterHash;
				stepOutcomes.push(integrityRes.step);
				if (!integrityRes.step.success) {
					allPassed = false;
				}
			}

			// Step 3: Retain execution report artifact in R2 with SHA-256 digest (skip if tenant revoked/purged)
			if (r2 && !(await isTenantRevoked(this.env, params.tenantId))) {
				const artifactMeta = await step.do('retain-artifact', async () => {
					const reportPayload = JSON.stringify(
						{
							runId: params.runId,
							tenantId: params.tenantId,
							repository: params.repository,
							commitSha: params.commitSha,
							pipeline: params.pipeline,
							repoProfile,
							lockfileHashBefore,
							lockfileHashAfter,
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
					if (await isTenantRevoked(this.env, params.tenantId)) {
						await r2.delete(key);
						return { key: undefined, digestHex: undefined };
					}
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
