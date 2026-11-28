/**
 * GitHub Agentic Workflows (gh-aw) & Actions scaffolding for exported VibeSDK repositories.
 */
import type { MemFS } from '../../agents/git/memfs';

export interface AgenticWorkflowScaffoldOptions {
	/** Include gh-aw PR code review markdown workflow (default: true) */
	enableCodeReviewAgent?: boolean;
	/** Include gh-aw issue triage & auto-fix markdown workflow (default: true) */
	enableIssueTriageAgent?: boolean;
	/** Include deterministic CI & Cloudflare deployment workflow (default: true) */
	enableCloudflareDeploy?: boolean;
	/** Optional repository name for metadata */
	repositoryName?: string;
	/** Enforce explicit authorization gate (default: false) */
	requireAuthorization?: boolean;
	/** Whether explicit authorization was granted */
	authorized?: boolean;
}

export interface GeneratedWorkflowFile {
	path: string;
	content: string;
}

const CODE_REVIEW_WORKFLOW = `---
on:
  pull_request:
    types: [opened, synchronize]
permissions:
  contents: read
  pull-requests: write
---

# VibeSDK Automated Code Review

Review the pull request diff for:
1. Type safety and potential runtime errors.
2. Security vulnerabilities (exposed secrets, injection vectors, unsafe auth).
3. Adherence to project conventions and clean error handling.

Provide concise, actionable inline review comments or a summary comment with suggested fixes.
`;

const ISSUE_TRIAGE_WORKFLOW = `---
on:
  issues:
    types: [opened, labeled]
permissions:
  contents: write
  issues: write
  pull-requests: write
---

# VibeSDK Issue Triage & Auto-Fix

When an issue is opened or labeled \`fix-with-vibe\`:
1. Inspect the repository codebase to locate the root cause.
2. Summarize your findings and reproduction steps on the issue.
3. If labeled \`fix-with-vibe\`, implement a minimal, tested fix on a new branch and open a Pull Request referencing this issue.
`;

const CLOUDFLARE_CI_WORKFLOW = `name: CI & Cloudflare Deploy

on:
  push:
    branches: [main]
  pull_request:
    branches: [main]

jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: oven-sh/setup-bun@v2
      - run: bun install --frozen-lockfile
      - run: bun run typecheck --if-present
      - run: bun test --if-present

  deploy:
    needs: verify
    if: github.ref == 'refs/heads/main' && github.event_name == 'push'
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: oven-sh/setup-bun@v2
      - run: bun install --frozen-lockfile
      - name: Deploy to Cloudflare
        uses: cloudflare/wrangler-action@v3
        with:
          apiToken: \${{ secrets.CLOUDFLARE_API_TOKEN }}
          accountId: \${{ secrets.CLOUDFLARE_ACCOUNT_ID }}
`;

/**
 * Build the list of `.github/workflows/*` files for a repository.
 */
export function generateAgenticWorkflowFiles(
	options: AgenticWorkflowScaffoldOptions = {}
): GeneratedWorkflowFile[] {
	const {
		enableCodeReviewAgent = true,
		enableIssueTriageAgent = true,
		enableCloudflareDeploy = true,
	} = options;

	const files: GeneratedWorkflowFile[] = [];

	if (enableCodeReviewAgent) {
		files.push({
			path: '/.github/workflows/vibe-code-review.md',
			content: CODE_REVIEW_WORKFLOW,
		});
	}

	if (enableIssueTriageAgent) {
		files.push({
			path: '/.github/workflows/vibe-issue-triage.md',
			content: ISSUE_TRIAGE_WORKFLOW,
		});
	}

	if (enableCloudflareDeploy) {
		files.push({
			path: '/.github/workflows/ci-deploy.yml',
			content: CLOUDFLARE_CI_WORKFLOW,
		});
	}

	// Compile executable Agentic Workflow lock file
	const lockEntries = files.map((f) => {
		// Synchronous deterministic lock entry
		let hash = 0;
		for (let i = 0; i < f.content.length; i++) {
			hash = (hash * 31 + f.content.charCodeAt(i)) >>> 0;
		}
		const hex = hash.toString(16).padStart(8, '0');
		return `${hex}  ${f.path.replace(/^\//, '')}`;
	});

	files.push({
		path: '/.github/workflows/vibe-agentic.lock',
		content: [
			'# VibeSDK Agentic Workflow Lock File',
			'# Generated automatically — do not edit manually.',
			`version = 1`,
			...lockEntries,
		].join('\n'),
	});

	return files;
}

/**
 * Inject agentic workflow files into an in-memory MemFS repository if not already present.
 */
export async function injectAgenticWorkflowsIntoMemFS(
	fs: MemFS,
	options: AgenticWorkflowScaffoldOptions = {}
): Promise<string[]> {
	if (options.requireAuthorization && !options.authorized) {
		throw new Error(
			'Workflow installation unauthorized: Explicit operator authorization required to install agentic workflows.'
		);
	}

	const files = generateAgenticWorkflowFiles(options);
	const written: string[] = [];

	if (files.length === 0) {
		return written;
	}

	await fs.mkdir('/.github/workflows', { recursive: true });

	for (const file of files) {
		try {
			await fs.stat(file.path);
			// Preserve existing user-customized workflow files
		} catch {
			await fs.writeFile(file.path, file.content);
			written.push(file.path);
		}
	}

	return written;
}
