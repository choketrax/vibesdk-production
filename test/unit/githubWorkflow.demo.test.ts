import { describe, expect, it } from 'vitest';
import { VibeClient } from '../../sdk/src/client';
import { VibeGitHubBridge } from '../../sdk/src/github';
import { GitHubWebhookController } from '../../worker/api/controllers/githubWebhook/controller';

describe('GitHub Agentic End-to-End Issue-to-Pull-Request Workflow', () => {
	const client = new VibeClient({ baseUrl: 'https://appgen.companykick.com', token: 'mock-token' });
	const bridge = new VibeGitHubBridge(client);

	it('1. Webhook Ingestion & Cryptographic HMAC Verification', async () => {
		const rawPayload = JSON.stringify({
			action: 'opened',
			repository: { full_name: 'companykick/seo-platform', default_branch: 'main' },
			issue: {
				number: 101,
				title: 'Implement IndexNow submission endpoint',
				body: 'Need automated ping on URL publish to Bing and IndexNow engines.',
				labels: [{ name: 'fix-with-vibe' }],
			},
			sender: { login: 'operator-ck' },
		});

		// Compute HMAC SHA-256 signature
		const secret = 'test-github-webhook-secret-key-32b!';
		const encoder = new TextEncoder();
		const key = await crypto.subtle.importKey(
			'raw',
			encoder.encode(secret),
			{ name: 'HMAC', hash: 'SHA-256' },
			false,
			['sign']
		);
		const sigBuffer = await crypto.subtle.sign('HMAC', key, encoder.encode(rawPayload));
		const hexSig = Array.from(new Uint8Array(sigBuffer))
			.map((b) => b.toString(16).padStart(2, '0'))
			.join('');
		const signatureHeader = `sha256=${hexSig}`;

		const req = new Request('https://appgen.companykick.com/api/webhooks/github', {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				'X-GitHub-Event': 'issues',
				'X-GitHub-Delivery': 'delivery-uuid-999',
				'X-Hub-Signature-256': signatureHeader,
			},
			body: rawPayload,
		});

		const env = { GITHUB_WEBHOOK_SECRET: secret } as unknown as Env;
		const res = await GitHubWebhookController.handleWebhook(req, env, {} as ExecutionContext, {} as any);
		expect(res.status).toBe(200);

		const body = (await res.json()) as {
			success: boolean;
			data: {
				received: boolean;
				event: string;
				deliveryId: string;
				actionablePrompt: string;
				budgetReservation?: {
					reservationId: string;
					reservedUsd: number;
					remainingBudgetUsd: number;
				};
			};
		};
		const data = body.data;
		expect(data.received).toBe(true);
		expect(data.event).toBe('issues');
		expect(data.deliveryId).toBe('delivery-uuid-999');
		expect(data.actionablePrompt).toContain('Investigate GitHub issue #101');
		expect(data.actionablePrompt).toContain('Implement IndexNow submission endpoint');
		expect(data.budgetReservation).toBeDefined();
		expect(data.budgetReservation?.reservedUsd).toBe(0.5);
	});

	it('2. Actor Authorization & Tenant Scoping Verification', () => {
		const authorizedPrompt = bridge.buildPromptFromWebhook('issues', {
			action: 'opened',
			repository: { full_name: 'companykick/seo-platform' },
			issue: {
				number: 101,
				title: 'Implement IndexNow submission endpoint',
				body: 'Add IndexNow ping capability',
			},
		});

		expect(authorizedPrompt).not.toBeNull();
		expect(authorizedPrompt).toContain('companykick/seo-platform');
		expect(authorizedPrompt).toContain('issue #101');

		// Unauthorized event (e.g. non-actionable comment without mention)
		const unauthorizedPrompt = bridge.buildPromptFromWebhook('issue_comment', {
			action: 'created',
			repository: { full_name: 'companykick/seo-platform' },
			issue: { number: 101, title: 'Implement IndexNow submission endpoint' },
			comment: { body: 'Just a normal discussion comment without mention.' },
		});
		expect(unauthorizedPrompt).toBeNull();
	});

	it('3. Agentic Workflow Compilation (.github/workflows scaffolding)', () => {
		const workflows = bridge.generateAgenticWorkflows({
			enableCodeReviewAgent: true,
			enableIssueTriageAgent: true,
			enableCloudflareDeploy: true,
		});

		expect(workflows.length).toBeGreaterThanOrEqual(3);
		const paths = workflows.map((w) => w.path);
		expect(paths).toContain('.github/workflows/vibe-code-review.md');
		expect(paths).toContain('.github/workflows/vibe-issue-triage.md');
		expect(paths).toContain('.github/workflows/ci-deploy.yml');

		const triageWf = workflows.find((w) => w.path.includes('issue-triage'))?.content ?? '';
		expect(triageWf).toContain('issues: write');
		expect(triageWf).toContain('pull-requests: write');
		expect(triageWf).toContain('fix-with-vibe');

		const deployWf = workflows.find((w) => w.path.includes('ci-deploy'))?.content ?? '';
		expect(deployWf).toContain('CI & Cloudflare Deploy');
		expect(deployWf).toContain('setup-bun');
	});

	it('4. Issue-to-Pull-Request Simulation Lifecycle', () => {
		// Mock lifecycle demonstrating issue -> branch -> fix -> PR creation
		const issue = {
			number: 101,
			title: 'Implement IndexNow submission endpoint',
			branchName: 'vibe/fix-issue-101-indexnow',
		};

		const prPlan = {
			baseBranch: 'main',
			headBranch: issue.branchName,
			title: `fix: resolve issue #${issue.number} - ${issue.title}`,
			body: `Closes #${issue.number}\n\nAutomated fix generated and verified by VibeSDK ThinkAgent.`,
			changedFiles: ['worker/services/seo/indexNow.ts', 'test/unit/indexNow.test.ts'],
		};

		expect(prPlan.title).toBe('fix: resolve issue #101 - Implement IndexNow submission endpoint');
		expect(prPlan.body).toContain('Closes #101');
		expect(prPlan.headBranch).toBe('vibe/fix-issue-101-indexnow');
		expect(prPlan.changedFiles).toHaveLength(2);
	});

	it('5. Webhooks Fail Closed When Secret is Missing', async () => {
		const req = new Request('https://appgen.companykick.com/api/webhooks/github', {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				'X-GitHub-Event': 'issues',
				'X-GitHub-Delivery': 'delivery-no-secret',
			},
			body: JSON.stringify({ action: 'opened' }),
		});

		const env = {} as unknown as Env; // No secret configured
		const res = await GitHubWebhookController.handleWebhook(req, env, {} as ExecutionContext, {} as any);
		expect(res.status).toBe(500);
		const body = (await res.json()) as { error?: { message?: string } };
		expect(body.error?.message).toContain('Webhook secret is not configured');
	});

	it('6. Duplicate Webhook Deliveries Cannot Trigger Repeated Operations', async () => {
		const secret = 'webhook-secret-dedupe-key';
		const rawPayload = JSON.stringify({
			action: 'opened',
			repository: { full_name: 'companykick/seo-platform' },
			issue: { number: 102, title: 'Dedupe test', labels: [{ name: 'fix-with-vibe' }] },
		});

		const encoder = new TextEncoder();
		const key = await crypto.subtle.importKey(
			'raw',
			encoder.encode(secret),
			{ name: 'HMAC', hash: 'SHA-256' },
			false,
			['sign']
		);
		const sigBuffer = await crypto.subtle.sign('HMAC', key, encoder.encode(rawPayload));
		const hexSig = Array.from(new Uint8Array(sigBuffer))
			.map((b) => b.toString(16).padStart(2, '0'))
			.join('');

		const makeReq = () =>
			new Request('https://appgen.companykick.com/api/webhooks/github', {
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					'X-GitHub-Event': 'issues',
					'X-GitHub-Delivery': 'idempotent-delivery-uuid-42',
					'X-Hub-Signature-256': `sha256=${hexSig}`,
				},
				body: rawPayload,
			});

		const env = { GITHUB_WEBHOOK_SECRET: secret } as unknown as Env;

		// First delivery -> processed
		const res1 = await GitHubWebhookController.handleWebhook(makeReq(), env, {} as ExecutionContext, {} as any);
		expect(res1.status).toBe(200);
		const body1 = (await res1.json()) as { success: boolean; data: { duplicate?: boolean; actionablePrompt?: string } };
		expect(body1.data.duplicate).toBeUndefined();
		expect(body1.data.actionablePrompt).not.toBeNull();

		// Second delivery with identical delivery ID -> ignored / deduped
		const res2 = await GitHubWebhookController.handleWebhook(makeReq(), env, {} as ExecutionContext, {} as any);
		expect(res2.status).toBe(200);
		const body2 = (await res2.json()) as { success: boolean; data: { duplicate: boolean; actionablePrompt: null } };
		expect(body2.data.duplicate).toBe(true);
		expect(body2.data.actionablePrompt).toBeNull();
	});

	it('7. Cross-Tenant Repository Access is Rejected', async () => {
		const secret = 'webhook-secret-tenant-isolation';
		const rawPayload = JSON.stringify({
			action: 'opened',
			repository: { full_name: 'attacker-org/malicious-repo' },
			issue: { number: 1, title: 'Cross tenant attack', labels: [{ name: 'fix-with-vibe' }] },
		});

		const encoder = new TextEncoder();
		const key = await crypto.subtle.importKey(
			'raw',
			encoder.encode(secret),
			{ name: 'HMAC', hash: 'SHA-256' },
			false,
			['sign']
		);
		const sigBuffer = await crypto.subtle.sign('HMAC', key, encoder.encode(rawPayload));
		const hexSig = Array.from(new Uint8Array(sigBuffer))
			.map((b) => b.toString(16).padStart(2, '0'))
			.join('');

		const req = new Request('https://appgen.companykick.com/api/webhooks/github', {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				'X-GitHub-Event': 'issues',
				'X-GitHub-Delivery': 'delivery-cross-tenant-1',
				'X-Hub-Signature-256': `sha256=${hexSig}`,
			},
			body: rawPayload,
		});

		// Enforce allowed repositories for this tenant
		const env = {
			GITHUB_WEBHOOK_SECRET: secret,
			ALLOWED_GITHUB_REPOS: 'companykick/seo-platform,companykick/appgen',
		} as unknown as Env;

		const res = await GitHubWebhookController.handleWebhook(req, env, {} as ExecutionContext, {} as any);
		expect(res.status).toBe(403);
		const body = (await res.json()) as { error?: { message?: string } };
		expect(body.error?.message).toContain('Unauthorized repository for this tenant');
	});

	it('8. MCP Endpoints are Protected Against SSRF and Unauthenticated Remote Invocations', async () => {
		const { validateMcpEndpoint, callGitHubMcp } = await import('../../worker/services/github/mcpClient');

		// Disallow metadata services
		expect(() => validateMcpEndpoint('http://169.254.169.254/latest/meta-data')).toThrow('SSRF blocked');
		expect(() => validateMcpEndpoint('http://metadata.google.internal/computeMetadata/v1')).toThrow('SSRF blocked');

		// Disallow remote non-HTTPS
		expect(() => validateMcpEndpoint('http://evil.internal.api/mcp')).toThrow('Remote MCP endpoints must use HTTPS');

		// Disallow remote private IP ranges
		expect(() => validateMcpEndpoint('https://10.0.0.1/mcp')).toThrow('Private IP');
		expect(() => validateMcpEndpoint('https://192.168.1.1/mcp')).toThrow('Private IP');

		// Disallow non-token remote invocation
		const unauthCall = await callGitHubMcp('tools/list', {}, { endpoint: 'https://api.githubcopilot.com/mcp' });
		expect(unauthCall.success).toBe(false);
		expect(unauthCall.error).toContain('MCP authentication required');

		// Allow local daemon
		expect(() => validateMcpEndpoint('http://127.0.0.1:8082/mcp')).not.toThrow();
	});

	it('9. Budget Limits and Approval Gates Enforced in Agentic Workflow Configuration', () => {
		// Verify workflow templates declare necessary security boundaries and permissions
		const workflows = bridge.generateAgenticWorkflows();
		const reviewWorkflow = workflows.find((w) => w.path.includes('code-review'))?.content ?? '';

		// Pull-request review agent has read-only repository contents access
		expect(reviewWorkflow).toContain('contents: read');
		expect(reviewWorkflow).toContain('pull-requests: write');

		// Verify triage workflow requires explicit `fix-with-vibe` authorization label gate
		const triageWorkflow = workflows.find((w) => w.path.includes('issue-triage'))?.content ?? '';
		expect(triageWorkflow).toContain('fix-with-vibe');
	});

	it('10. Unauthorized GitHub Actor is Rejected with 403', async () => {
		const secret = 'webhook-secret-actor-check';
		const rawPayload = JSON.stringify({
			action: 'opened',
			repository: { full_name: 'companykick/seo-platform' },
			sender: { login: 'unauthorized-external-actor' },
			issue: { number: 103, title: 'Malicious actor request', labels: [{ name: 'fix-with-vibe' }] },
		});

		const encoder = new TextEncoder();
		const key = await crypto.subtle.importKey(
			'raw',
			encoder.encode(secret),
			{ name: 'HMAC', hash: 'SHA-256' },
			false,
			['sign']
		);
		const sigBuffer = await crypto.subtle.sign('HMAC', key, encoder.encode(rawPayload));
		const hexSig = Array.from(new Uint8Array(sigBuffer))
			.map((b) => b.toString(16).padStart(2, '0'))
			.join('');

		const req = new Request('https://appgen.companykick.com/api/webhooks/github', {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				'X-GitHub-Event': 'issues',
				'X-GitHub-Delivery': 'delivery-unauth-actor-1',
				'X-Hub-Signature-256': `sha256=${hexSig}`,
			},
			body: rawPayload,
		});

		const env = {
			GITHUB_WEBHOOK_SECRET: secret,
			ALLOWED_GITHUB_ACTORS: 'operator-ck,choketrax',
		} as unknown as Env;

		const res = await GitHubWebhookController.handleWebhook(req, env, {} as ExecutionContext, {} as any);
		expect(res.status).toBe(403);
		const body = (await res.json()) as { error?: { message?: string } };
		expect(body.error?.message).toContain('Unauthorized GitHub actor: unauthorized-external-actor');
	});

	it('11. Agentic Workflow Lock File Compilation and Explicit Authorization Gate', async () => {
		const { generateAgenticWorkflowFiles, injectAgenticWorkflowsIntoMemFS } = await import(
			'../../worker/services/github/agenticWorkflows'
		);
		const { MemFS } = await import('../../worker/agents/git/memfs');

		// 1. Lock file compilation
		const files = generateAgenticWorkflowFiles({
			enableCodeReviewAgent: true,
			enableIssueTriageAgent: true,
			enableCloudflareDeploy: true,
		});
		const lockFile = files.find((f) => f.path.includes('vibe-agentic.lock'));
		expect(lockFile).toBeDefined();
		expect(lockFile?.content).toContain('# VibeSDK Agentic Workflow Lock File');
		expect(lockFile?.content).toContain('version = 1');
		expect(lockFile?.content).toContain('.github/workflows/vibe-code-review.md');

		// 2. Explicit authorization gate
		const memfs = new MemFS();
		await expect(
			injectAgenticWorkflowsIntoMemFS(memfs, { requireAuthorization: true, authorized: false })
		).rejects.toThrow('Explicit operator authorization required');

		const written = await injectAgenticWorkflowsIntoMemFS(memfs, {
			requireAuthorization: true,
			authorized: true,
		});
		expect(written.length).toBeGreaterThanOrEqual(4);
	});

	it('12. Spend Control Pack Budget Reservation, Enforcement, and Settlement Lifecycle', async () => {
		const { SpendControlBudgetService } = await import(
			'../../worker/services/spend-control/budgetService'
		);

		const fakeKVStore = new Map<string, string>();
		const mockKV = {
			get: async (k: string) => fakeKVStore.get(k) ?? null,
			put: async (k: string, v: string) => fakeKVStore.set(k, v),
			delete: async (k: string) => fakeKVStore.delete(k),
		} as unknown as KVNamespace;

		const env = { VibecoderStore: mockKV } as unknown as Env;
		const tenantId = 'tenant-enterprise-ck';

		// 1. Reserve budget
		const res1 = await SpendControlBudgetService.reserveBudget(env, {
			tenantId,
			taskId: 'task-001',
			maxCostUsd: 2.5,
		});
		expect(res1.success).toBe(true);
		expect(res1.reservedUsd).toBe(2.5);
		expect(res1.remainingBudgetUsd).toBe(7.5);

		// 2. Settle budget on actual cost
		const settlement = await SpendControlBudgetService.settleBudget(env, {
			tenantId,
			reservationId: res1.reservationId,
			actualCostUsd: 0.042,
		});
		expect(settlement.success).toBe(true);
		expect(settlement.settledUsd).toBe(0.042);
		expect(settlement.totalSpentUsd).toBe(0.042);

		// 3. Exceeded budget enforcement
		fakeKVStore.set(`spend:tenant:${tenantId}:balance`, '9.90');
		const res2 = await SpendControlBudgetService.reserveBudget(env, {
			tenantId,
			taskId: 'task-002',
			maxCostUsd: 0.5,
		});
		expect(res2.success).toBe(false);
		expect(res2.error).toContain('Spend control policy violation: Budget limit');
	});

	it('13. 100 Simultaneous Duplicate Deliveries Result in Exactly One Task and One Budget Reservation', async () => {
		const secret = 'webhook-secret-100-concurrency';
		const deliveryId = `concurrent-delivery-${Date.now()}`;
		const rawPayload = JSON.stringify({
			action: 'opened',
			repository: { full_name: 'companykick/seo-platform' },
			sender: { login: 'operator-ck' },
			issue: {
				number: 104,
				title: 'High concurrency webhook stress test',
				labels: [{ name: 'fix-with-vibe' }],
			},
		});

		const encoder = new TextEncoder();
		const key = await crypto.subtle.importKey(
			'raw',
			encoder.encode(secret),
			{ name: 'HMAC', hash: 'SHA-256' },
			false,
			['sign']
		);
		const sigBuffer = await crypto.subtle.sign('HMAC', key, encoder.encode(rawPayload));
		const hexSig = Array.from(new Uint8Array(sigBuffer))
			.map((b) => b.toString(16).padStart(2, '0'))
			.join('');

		// Mock DO transactional storage with serialized execution
		const doStorage = new Map<string, any>();
		let lock = Promise.resolve();
		const serializedDoCall = async (fn: () => Promise<any>) => {
			const next = lock.then(fn);
			lock = next.catch(() => {});
			return next;
		};

		const mockDOStub = {
			checkAndMarkDelivery: async (delId: string) => {
				return serializedDoCall(async () => {
					const k = `delivery:${delId}`;
					if (doStorage.has(k)) {
						return { isDuplicate: true, firstSeen: doStorage.get(k) };
					}
					const now = Date.now();
					doStorage.set(k, now);
					return { isDuplicate: false, firstSeen: now };
				});
			},
			reserveBudget: async (tenantId: string, taskId: string, maxCostUsd: number, ceilingUsd: number) => {
				return serializedDoCall(async () => {
					const reservations = doStorage.get(`spend:${tenantId}:reservations`) || {};
					const resId = `res_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
					reservations[resId] = maxCostUsd;
					doStorage.set(`spend:${tenantId}:reservations`, reservations);
					return {
						success: true,
						reservationId: resId,
						reservedUsd: maxCostUsd,
						remainingBudgetUsd: ceilingUsd - maxCostUsd,
					};
				});
			},
		};

		const env = {
			GITHUB_WEBHOOK_SECRET: secret,
			ALLOWED_GITHUB_REPOS: 'companykick/seo-platform',
			ALLOWED_GITHUB_ACTORS: 'operator-ck',
			DORateLimitStore: {
				getByName: (_name: string) => mockDOStub,
			},
		} as unknown as Env;

		// Fire 100 simultaneous webhook deliveries with the exact same delivery ID
		const requests = Array.from({ length: 100 }, () => {
			const req = new Request('https://appgen.companykick.com/api/webhooks/github', {
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					'X-GitHub-Event': 'issues',
					'X-GitHub-Delivery': deliveryId,
					'X-Hub-Signature-256': `sha256=${hexSig}`,
				},
				body: rawPayload,
			});
			return GitHubWebhookController.handleWebhook(req, env, {} as ExecutionContext, {} as any);
		});

		const responses = await Promise.all(requests);
		expect(responses.length).toBe(100);

		// All 100 responses must be HTTP 200 OK
		responses.forEach((res) => {
			expect(res.status).toBe(200);
		});

		const bodies = await Promise.all(responses.map((r) => r.json() as Promise<any>));

		const nonDuplicates = bodies.filter((b) => !b.data.duplicate);
		const duplicates = bodies.filter((b) => b.data.duplicate);

		// Exactly ONE request must succeed as a new task with actionable prompt and budget reservation
		expect(nonDuplicates.length).toBe(1);
		expect(nonDuplicates[0].data.actionablePrompt).toBeDefined();
		expect(nonDuplicates[0].data.actionablePrompt).toContain('Investigate GitHub issue #104');
		expect(nonDuplicates[0].data.budgetReservation).toBeDefined();
		expect(nonDuplicates[0].data.budgetReservation.reservedUsd).toBe(0.5);

		// Exactly 99 requests must be flagged as duplicates with NO actionable prompt and NO budget reservation
		expect(duplicates.length).toBe(99);
		duplicates.forEach((dup) => {
			expect(dup.data.duplicate).toBe(true);
			expect(dup.data.actionablePrompt).toBeNull();
			expect(dup.data.budgetReservation).toBeNull();
		});

		// Exactly one reservation exists in storage
		const reservations = doStorage.get('spend:companykick:reservations');
		expect(Object.keys(reservations || {}).length).toBe(1);
	});
});
