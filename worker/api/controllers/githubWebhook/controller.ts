import { BaseController } from '../baseController';
import { RouteContext } from '../../types/route-context';
import { createLogger } from '../../../logger';

export interface GitHubWebhookPayload {
	action?: string;
	repository?: {
		full_name?: string;
		html_url?: string;
		default_branch?: string;
	};
	sender?: {
		login?: string;
	};
	issue?: {
		number?: number;
		title?: string;
		body?: string;
		html_url?: string;
		labels?: Array<{ name?: string }>;
	};
	pull_request?: {
		number?: number;
		title?: string;
		body?: string;
		html_url?: string;
		head?: { ref?: string };
		base?: { ref?: string };
	};
	comment?: {
		body?: string;
		html_url?: string;
	};
	ref?: string;
	commits?: Array<{ id?: string; message?: string }>;
}

async function verifyGitHubSignature(
	rawBody: string,
	signatureHeader: string | null,
	secret: string
): Promise<boolean> {
	if (!signatureHeader || !signatureHeader.startsWith('sha256=')) {
		return false;
	}

	const encoder = new TextEncoder();
	const key = await crypto.subtle.importKey(
		'raw',
		encoder.encode(secret),
		{ name: 'HMAC', hash: 'SHA-256' },
		false,
		['sign']
	);

	const signatureBuffer = await crypto.subtle.sign('HMAC', key, encoder.encode(rawBody));
	const expectedHex = Array.from(new Uint8Array(signatureBuffer))
		.map((b) => b.toString(16).padStart(2, '0'))
		.join('');

	const providedHex = signatureHeader.slice(7).toLowerCase();
	if (providedHex.length !== expectedHex.length) {
		return false;
	}

	let mismatch = 0;
	for (let i = 0; i < expectedHex.length; i++) {
		mismatch |= expectedHex.charCodeAt(i) ^ providedHex.charCodeAt(i);
	}
	return mismatch === 0;
}

function buildActionablePrompt(event: string, payload: GitHubWebhookPayload): string | null {
	const repo = payload.repository?.full_name ?? 'unknown/repo';

	if (event === 'issues' && payload.issue) {
		const hasVibeLabel = payload.issue.labels?.some((l) => l.name === 'fix-with-vibe') ?? false;
		if (payload.action === 'opened' || (payload.action === 'labeled' && hasVibeLabel)) {
			return [
				`Investigate GitHub issue #${payload.issue.number} in ${repo}: "${payload.issue.title}".`,
				payload.issue.body ? `Details:\n${payload.issue.body}` : '',
				'Locate the root cause, implement a fix, verify with typecheck/tests, and prepare a PR.',
			]
				.filter(Boolean)
				.join('\n\n');
		}
	}

	if (event === 'pull_request' && payload.pull_request) {
		if (payload.action === 'opened' || payload.action === 'synchronize') {
			return [
				`Review Pull Request #${payload.pull_request.number} in ${repo}: "${payload.pull_request.title}".`,
				`Branch: ${payload.pull_request.head?.ref ?? 'unknown'} -> ${payload.pull_request.base?.ref ?? 'main'}`,
				'Check for type errors, security issues, and regressions.',
			].join('\n\n');
		}
	}

	if (event === 'issue_comment' && payload.comment?.body && payload.issue) {
		if (payload.comment.body.includes('@vibe')) {
			return [
				`Respond to @vibe mention on ${repo}#${payload.issue.number} ("${payload.issue.title}").`,
				`Comment:\n${payload.comment.body}`,
			].join('\n\n');
		}
	}

	return null;
}

const PROCESSED_DELIVERIES = new Map<string, number>();
const MAX_DELIVERY_CACHE_SIZE = 1000;
const DELIVERY_TTL_MS = 24 * 60 * 60 * 1000;

export function isDuplicateDelivery(deliveryId: string): boolean {
	if (!deliveryId) return false;
	const now = Date.now();
	if (PROCESSED_DELIVERIES.size > MAX_DELIVERY_CACHE_SIZE) {
		for (const [id, ts] of PROCESSED_DELIVERIES.entries()) {
			if (now - ts > DELIVERY_TTL_MS) {
				PROCESSED_DELIVERIES.delete(id);
			}
		}
	}
	if (PROCESSED_DELIVERIES.has(deliveryId)) {
		return true;
	}
	PROCESSED_DELIVERIES.set(deliveryId, now);
	return false;
}

export class GitHubWebhookController extends BaseController {
	static readonly logger = createLogger('GitHubWebhookController');

	static async handleWebhook(
		request: Request,
		env: Env,
		_ctx: ExecutionContext,
		_context: RouteContext
	): Promise<Response> {
		const event = request.headers.get('X-GitHub-Event') || 'unknown';
		const deliveryId = request.headers.get('X-GitHub-Delivery') || '';
		const signature = request.headers.get('X-Hub-Signature-256');
		const rawBody = await request.text();

		const webhookSecret = (env as unknown as Record<string, string | undefined>)
			.GITHUB_WEBHOOK_SECRET;

		// Security: Fail closed if secret is not configured
		if (!webhookSecret?.trim()) {
			GitHubWebhookController.logger.error('Webhook rejected: GITHUB_WEBHOOK_SECRET is not configured (fail-closed)', {
				event,
				deliveryId,
			});
			return GitHubWebhookController.createErrorResponse('Webhook secret is not configured', 500);
		}

		const valid = await verifyGitHubSignature(rawBody, signature, webhookSecret.trim());
		if (!valid) {
			GitHubWebhookController.logger.warn('Rejected webhook with invalid signature', {
				event,
				deliveryId,
			});
			return GitHubWebhookController.createErrorResponse('Invalid webhook signature', 401);
		}

		// Security: Deduplicate repeated webhook deliveries
		if (deliveryId && isDuplicateDelivery(deliveryId)) {
			GitHubWebhookController.logger.warn('Duplicate webhook delivery ignored', { deliveryId, event });
			return GitHubWebhookController.createSuccessResponse({
				received: true,
				duplicate: true,
				event,
				deliveryId,
				actionablePrompt: null,
				message: 'Duplicate delivery already processed',
			});
		}

		let payload: GitHubWebhookPayload;
		try {
			payload = JSON.parse(rawBody) as GitHubWebhookPayload;
		} catch {
			return GitHubWebhookController.createErrorResponse('Invalid JSON payload', 400);
		}

		const repository = payload.repository?.full_name ?? null;

		// Security: Prevent cross-tenant repository access if tenant repository allowlist is defined
		const allowedRepos = (env as unknown as Record<string, string | undefined>).ALLOWED_GITHUB_REPOS;
		if (allowedRepos?.trim() && repository) {
			const allowedList = allowedRepos.split(',').map((r) => r.trim().toLowerCase());
			if (!allowedList.includes(repository.toLowerCase())) {
				GitHubWebhookController.logger.warn('Rejected cross-tenant webhook repository access', {
					repository,
					event,
				});
				return GitHubWebhookController.createErrorResponse('Unauthorized repository for this tenant', 403);
			}
		}

		const actionablePrompt = buildActionablePrompt(event, payload);

		GitHubWebhookController.logger.info('GitHub webhook received', {
			event,
			action: payload.action ?? null,
			repository,
			deliveryId,
			hasActionablePrompt: Boolean(actionablePrompt),
		});

		return GitHubWebhookController.createSuccessResponse({
			received: true,
			event,
			action: payload.action ?? null,
			repository,
			deliveryId,
			actionablePrompt,
		});
	}
}
