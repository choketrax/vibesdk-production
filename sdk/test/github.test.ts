import { describe, expect, it } from 'bun:test';
import { VibeClient } from '../src/client';
import { VibeGitHubBridge } from '../src/github';

describe('VibeGitHubBridge', () => {
	const client = new VibeClient({ baseUrl: 'http://localhost:5173', token: 'test-token' });
	const bridge = new VibeGitHubBridge(client);

	it('builds an actionable prompt from an opened issue webhook', () => {
		const prompt = bridge.buildPromptFromWebhook('issues', {
			action: 'opened',
			repository: { full_name: 'choketrax/thinkrail' },
			issue: {
				number: 42,
				title: 'Fix CORS headers',
				body: 'Preflight requests fail on /api/agent',
			},
		});

		expect(prompt).toContain('choketrax/thinkrail');
		expect(prompt).toContain('#42');
		expect(prompt).toContain('Fix CORS headers');
		expect(prompt).toContain('Preflight requests fail');
	});

	it('ignores unlabeled issue edits and non-@vibe comments', () => {
		const ignoredLabel = bridge.buildPromptFromWebhook('issues', {
			action: 'labeled',
			repository: { full_name: 'choketrax/thinkrail' },
			issue: { number: 1, title: 'Docs', labels: [{ name: 'documentation' }] },
		});
		const ignoredComment = bridge.buildPromptFromWebhook('issue_comment', {
			action: 'created',
			repository: { full_name: 'choketrax/thinkrail' },
			issue: { number: 1, title: 'Docs' },
			comment: { body: 'Looks good to me!' },
		});

		expect(ignoredLabel).toBeNull();
		expect(ignoredComment).toBeNull();
	});

	it('triggers on @vibe mention in issue comments', () => {
		const prompt = bridge.buildPromptFromWebhook('issue_comment', {
			action: 'created',
			repository: { full_name: 'choketrax/cloud-claw-final' },
			issue: { number: 7, title: 'Broken build' },
			comment: { body: '@vibe please fix the failing test' },
		});

		expect(prompt).toContain('@vibe');
		expect(prompt).toContain('choketrax/cloud-claw-final#7');
	});

	it('generates gh-aw and Cloudflare CI/CD workflow files', () => {
		const files = bridge.generateAgenticWorkflows();
		const paths = files.map((f) => f.path);

		expect(paths).toContain('.github/workflows/vibe-code-review.md');
		expect(paths).toContain('.github/workflows/vibe-issue-triage.md');
		expect(paths).toContain('.github/workflows/ci-deploy.yml');
	});
});
