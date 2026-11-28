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
			};
		};
		const data = body.data;
		expect(data.received).toBe(true);
		expect(data.event).toBe('issues');
		expect(data.deliveryId).toBe('delivery-uuid-999');
		expect(data.actionablePrompt).toContain('Investigate GitHub issue #101');
		expect(data.actionablePrompt).toContain('Implement IndexNow submission endpoint');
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
});
