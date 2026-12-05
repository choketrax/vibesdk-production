import { BaseController } from '../baseController';
import { RouteContext } from '../../types/route-context';
import { createLogger } from '../../../logger';
import {
	SpendControlBudgetService,
	BudgetReservationResult,
} from '../../../services/spend-control/budgetService';
import {
	AUTHORIZED_CI_PIPELINES,
	buildSandboxInstanceId,
	purgeTenantCiData,
	resolveTenantWebhookPolicy,
	type AuthorizedCiPipeline,
	type VibeCiWorkflowParams,
} from '../../../services/ci/cloudflareCiService';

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

export async function checkAndMarkDurableDelivery(
	env: Env,
	deliveryId: string
): Promise<boolean> {
	if (!deliveryId) return false;

	// Transactional Durable Object storage check (strong serialization & mutual exclusion)
	if (env.DORateLimitStore) {
		const stub = (env.DORateLimitStore as any).getByName('webhook:deliveries');
		const result = await stub.checkAndMarkDelivery(deliveryId);
		return result.isDuplicate;
	}

	const kv = (env as unknown as { VibecoderStore?: KVNamespace }).VibecoderStore;
	if (kv) {
		const key = `webhook:delivery:${deliveryId}`;
		const existing = await kv.get(key);
		if (existing) {
			return true;
		}
		await kv.put(key, Date.now().toString(), { expirationTtl: 86400 });
		return false;
	}
	return isDuplicateDelivery(deliveryId);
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

		let parsedTenantId: string | null = null;
		let parsedRepo: string | null = null;
		try {
			const peek = JSON.parse(rawBody) as { repository?: { full_name?: string } };
			parsedRepo = peek.repository?.full_name ?? null;
			parsedTenantId = parsedRepo?.split('/')[0] ?? null;
		} catch {
			// Invalid JSON will be handled after signature check
		}

		const policy = await resolveTenantWebhookPolicy(env, parsedTenantId, parsedRepo);
		const webhookSecret = policy.webhookSecret;

		// Security: Fail closed if secret is not configured or tenant policy is missing/revoked
		if (!webhookSecret?.trim()) {
			GitHubWebhookController.logger.error('Webhook rejected: GITHUB_WEBHOOK_SECRET is not configured (fail-closed)', {
				event,
				deliveryId,
				policySource: policy.source,
			});
			const status = policy.source === 'revoked' || policy.source === 'missing-tenant-policy' ? 401 : 500;
			return GitHubWebhookController.createErrorResponse('Webhook secret is not configured', status);
		}

		const valid = await verifyGitHubSignature(rawBody, signature, webhookSecret.trim());
		if (!valid) {
			GitHubWebhookController.logger.warn('Rejected webhook with invalid signature', {
				event,
				deliveryId,
			});
			return GitHubWebhookController.createErrorResponse('Invalid webhook signature', 401);
		}

		// Security: Durable atomic deduplication across isolates using Cloudflare KV/DO
		const isDupe = await checkAndMarkDurableDelivery(env, deliveryId);
		if (isDupe) {
			GitHubWebhookController.logger.warn('Duplicate webhook delivery ignored (durable idempotency)', { deliveryId, event });
			return GitHubWebhookController.createSuccessResponse({
				received: true,
				duplicate: true,
				event,
				deliveryId,
				actionablePrompt: null,
				budgetReservation: null,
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
		if (policy.allowedRepos && repository) {
			if (!policy.allowedRepos.includes(repository.toLowerCase())) {
				GitHubWebhookController.logger.warn('Rejected cross-tenant webhook repository access', {
					repository,
					event,
					policySource: policy.source,
				});
				return GitHubWebhookController.createErrorResponse('Unauthorized repository for this tenant', 403);
			}
		}

		// Security: Bind repository authorization to verified tenant identity and GitHub actor permissions
		const actor = payload.sender?.login;
		if (policy.allowedActors && actor) {
			if (!policy.allowedActors.includes(actor.toLowerCase())) {
				GitHubWebhookController.logger.warn('Rejected unauthorized GitHub actor', {
					actor,
					repository,
					event,
					policySource: policy.source,
				});
				return GitHubWebhookController.createErrorResponse(`Unauthorized GitHub actor: ${actor}`, 403);
			}
		}

		const actionablePrompt = buildActionablePrompt(event, payload);

		// Spend Control Pack: Budget Reservation before task execution
		let budgetReservation: BudgetReservationResult | null = null;
		if (actionablePrompt && repository) {
			const tenantId = repository.split('/')[0] || 'default-tenant';
			budgetReservation = await SpendControlBudgetService.reserveBudget(env, {
				tenantId,
				taskId: deliveryId || `task-${Date.now()}`,
				maxCostUsd: 0.50, // Execution ceiling per engineering task
			});

			if (!budgetReservation.success) {
				GitHubWebhookController.logger.error('Execution rejected by SpendControlPack budget limits', {
					tenantId,
					error: budgetReservation.error,
				});
				return GitHubWebhookController.createErrorResponse(
					budgetReservation.error || 'Spend control budget exceeded',
					402
				);
			}
		}

		GitHubWebhookController.logger.info('GitHub webhook received and authorized', {
			event,
			action: payload.action ?? null,
			repository,
			actor,
			deliveryId,
			hasActionablePrompt: Boolean(actionablePrompt),
			budgetReservationId: budgetReservation?.reservationId ?? null,
		});

		return GitHubWebhookController.createSuccessResponse({
			received: true,
			event,
			action: payload.action ?? null,
			repository,
			actor: actor ?? null,
			deliveryId,
			actionablePrompt,
			budgetReservation: budgetReservation
				? {
						reservationId: budgetReservation.reservationId,
						reservedUsd: budgetReservation.reservedUsd,
						remainingBudgetUsd: budgetReservation.remainingBudgetUsd,
				  }
				: null,
		});
	}

	/**
	 * Execute pre-PR CI verification via CloudflareCiService + UserAppSandboxService.
	 * Protected by HMAC-SHA256 signature, tenant repository allowlist, and SpendControlBudgetService.
	 */
	static async handlePrePrCi(
		request: Request,
		env: Env,
		_ctx: ExecutionContext,
		_context: RouteContext
	): Promise<Response> {
		const rawBody = await request.text();
		const signature = request.headers.get('X-Hub-Signature-256');

		let body: {
			repository?: string;
			tenantId?: string;
			branch?: string;
			commitSha?: string;
			actor?: string;
			cacheKey?: string;
			maxCostUsd?: number;
			pipeline?: string;
			steps?: unknown;
			command?: unknown;
		};
		try {
			body = JSON.parse(rawBody);
		} catch {
			return GitHubWebhookController.createErrorResponse('Invalid JSON payload', 400);
		}

		const repository = (body.repository || '').trim();
		const repoOwner = repository.split('/')[0]?.trim().toLowerCase() || '';
		if (!repository || !repoOwner) {
			return GitHubWebhookController.createErrorResponse('Repository and tenant identity are required', 400);
		}
		if (body.tenantId && body.tenantId.trim().toLowerCase() !== repoOwner) {
			return GitHubWebhookController.createErrorResponse('Forbidden: forged tenant identifier', 403);
		}
		const tenantId = repoOwner;

		const policy = await resolveTenantWebhookPolicy(env, tenantId, repository);
		if (!policy.webhookSecret?.trim()) {
			return GitHubWebhookController.createErrorResponse(
				`Webhook rejected: tenant policy is missing, invalid, or revoked (${policy.source})`,
				401
			);
		}
		const valid = await verifyGitHubSignature(rawBody, signature, policy.webhookSecret.trim());
		if (!valid) {
			return GitHubWebhookController.createErrorResponse('Invalid webhook signature', 401);
		}

		// Security: Reject arbitrary shell commands from webhook payloads
		if (body.steps !== undefined || body.command !== undefined) {
			return GitHubWebhookController.createErrorResponse(
				'Arbitrary shell commands are not permitted; specify an authorized pipeline preset.',
				400
			);
		}

		const pipelineKey = (body.pipeline || 'verify') as AuthorizedCiPipeline;
		if (!(pipelineKey in AUTHORIZED_CI_PIPELINES)) {
			return GitHubWebhookController.createErrorResponse(
				`Unsupported pipeline preset: ${body.pipeline}`,
				400
			);
		}

		if (policy.allowedRepos && !policy.allowedRepos.includes(repository.toLowerCase())) {
			return GitHubWebhookController.createErrorResponse('Unauthorized repository for this tenant', 403);
		}

		const actor = body.actor?.trim().toLowerCase();
		if (policy.allowedActors && (!actor || !policy.allowedActors.includes(actor))) {
			return GitHubWebhookController.createErrorResponse('Unauthorized actor for this tenant', 403);
		}

		const runId = `ci-${tenantId}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
		const maxCostUsd = body.maxCostUsd ?? 0.25;

		// Governance: Atomic budget reservation before launching durable Workflow
		const reservation = await SpendControlBudgetService.reserveBudget(env, {
			tenantId,
			taskId: runId,
			maxCostUsd,
		});
		if (!reservation.success) {
			return GitHubWebhookController.createErrorResponse(
				reservation.error || 'Spend control budget exceeded',
				402
			);
		}

		const ciWorkflow = (env as unknown as { CI_WORKFLOW?: Workflow<VibeCiWorkflowParams> }).CI_WORKFLOW;
		if (!ciWorkflow) {
			await SpendControlBudgetService.settleBudget(env, {
				tenantId,
				reservationId: reservation.reservationId,
				actualCostUsd: 0,
			});
			return GitHubWebhookController.createErrorResponse('CI_WORKFLOW binding is not configured', 500);
		}

		const instance = await ciWorkflow.create({
			id: runId,
			params: {
				runId,
				tenantId,
				repository,
				branch: body.branch || 'main',
				commitSha: body.commitSha || 'HEAD',
				pipeline: pipelineKey,
				reservationId: reservation.reservationId,
				maxCostUsd,
				cacheKey: body.cacheKey,
			},
		});

		return new Response(
			JSON.stringify({
				success: true,
				data: {
					runId,
					workflowInstanceId: instance.id,
					status: 'queued',
					pipeline: pipelineKey,
					repository,
					commitSha: body.commitSha || 'HEAD',
					budgetReservationId: reservation.reservationId,
				},
			}),
			{ status: 202, headers: { 'Content-Type': 'application/json' } }
		);
	}

	/**
	 * Query status and durable output of an asynchronous Cloudflare CI Workflow run.
	 */
	static async handlePrePrCiStatus(
		request: Request,
		env: Env,
		_ctx: ExecutionContext,
		_context: RouteContext
	): Promise<Response> {
		const rawBody = await request.text();
		const signature = request.headers.get('X-Hub-Signature-256');
		let parsed: { runId?: string; repository?: string; tenantId?: string };
		try {
			parsed = JSON.parse(rawBody);
		} catch {
			return GitHubWebhookController.createErrorResponse('Invalid JSON payload', 400);
		}
		const { runId, repository, tenantId: explicitTenantId } = parsed;
		if (!runId || !repository) {
			return GitHubWebhookController.createErrorResponse('runId and repository are required', 400);
		}
		const tenantId = repository.split('/')[0]?.trim().toLowerCase() || '';
		if (!tenantId) {
			return GitHubWebhookController.createErrorResponse('Invalid repository tenant identity', 400);
		}
		if (explicitTenantId && explicitTenantId.trim().toLowerCase() !== tenantId) {
			return GitHubWebhookController.createErrorResponse('Forbidden: forged tenant identifier', 403);
		}

		const policy = await resolveTenantWebhookPolicy(env, tenantId, repository);
		if (!policy.webhookSecret?.trim()) {
			return GitHubWebhookController.createErrorResponse(
				`Webhook rejected: tenant policy is missing, invalid, or revoked (${policy.source})`,
				401
			);
		}
		if (!(await verifyGitHubSignature(rawBody, signature, policy.webhookSecret.trim()))) {
			return GitHubWebhookController.createErrorResponse('Invalid webhook signature', 401);
		}
		if (policy.allowedRepos && !policy.allowedRepos.includes(repository.toLowerCase())) {
			return GitHubWebhookController.createErrorResponse('Unauthorized repository for this tenant', 403);
		}
		if (!runId.startsWith(`ci-${tenantId}-`)) {
			return GitHubWebhookController.createErrorResponse('Forbidden: cross-tenant CI run access denied', 403);
		}

		const ciWorkflow = (env as unknown as { CI_WORKFLOW?: Workflow<VibeCiWorkflowParams> }).CI_WORKFLOW;
		if (!ciWorkflow) {
			return GitHubWebhookController.createErrorResponse('CI_WORKFLOW binding is not configured', 500);
		}

		const instance = await ciWorkflow.get(runId);
		const status = await instance.status();
		return new Response(JSON.stringify({ success: true, data: { runId, ...status } }), {
			status: 200,
			headers: { 'Content-Type': 'application/json' },
		});
	}

	/**
	 * Cancel an active Cloudflare CI Workflow run, destroy its sandbox, and settle budget.
	 */
	static async handlePrePrCiCancel(
		request: Request,
		env: Env,
		_ctx: ExecutionContext,
		_context: RouteContext
	): Promise<Response> {
		const rawBody = await request.text();
		const signature = request.headers.get('X-Hub-Signature-256');
		let parsed: { runId?: string; tenantId?: string; repository?: string; reservationId?: string };
		try {
			parsed = JSON.parse(rawBody);
		} catch {
			return GitHubWebhookController.createErrorResponse('Invalid JSON payload', 400);
		}
		const { runId, tenantId: rawTenantId, repository, reservationId } = parsed;
		if (!runId || !rawTenantId) {
			return GitHubWebhookController.createErrorResponse('runId and tenantId are required', 400);
		}
		const tenantId = rawTenantId.trim().toLowerCase();
		if (repository && repository.split('/')[0]?.trim().toLowerCase() !== tenantId) {
			return GitHubWebhookController.createErrorResponse('Forbidden: forged tenant identifier', 403);
		}

		const policy = await resolveTenantWebhookPolicy(env, tenantId, repository ?? null);
		if (!policy.webhookSecret?.trim()) {
			return GitHubWebhookController.createErrorResponse(
				`Webhook rejected: tenant policy is missing, invalid, or revoked (${policy.source})`,
				401
			);
		}
		if (!(await verifyGitHubSignature(rawBody, signature, policy.webhookSecret.trim()))) {
			return GitHubWebhookController.createErrorResponse('Invalid webhook signature', 401);
		}
		if (policy.allowedRepos && repository && !policy.allowedRepos.includes(repository.toLowerCase())) {
			return GitHubWebhookController.createErrorResponse('Unauthorized repository for this tenant', 403);
		}
		if (!runId.startsWith(`ci-${tenantId}-`)) {
			return GitHubWebhookController.createErrorResponse('Forbidden: cross-tenant CI run cancellation denied', 403);
		}

		const ciWorkflow = (env as unknown as { CI_WORKFLOW?: Workflow<VibeCiWorkflowParams> }).CI_WORKFLOW;
		if (!ciWorkflow) {
			return GitHubWebhookController.createErrorResponse('CI_WORKFLOW binding is not configured', 500);
		}

		const instance = await ciWorkflow.get(runId);
		await instance.terminate();

		const sandboxBinding = (env as unknown as { Sandbox?: any }).Sandbox;
		if (sandboxBinding) {
			try {
				const { getSandbox } = await import('@cloudflare/sandbox');
				await getSandbox(sandboxBinding, buildSandboxInstanceId(runId)).destroy();
			} catch {
				// Sandbox may already be destroyed
			}
		}

		if (reservationId) {
			await SpendControlBudgetService.settleBudget(env, {
				tenantId,
				reservationId,
				actualCostUsd: 0,
			});
		}

		return new Response(
			JSON.stringify({ success: true, data: { runId, cancelled: true, cleanedUp: true } }),
			{ status: 200, headers: { 'Content-Type': 'application/json' } }
		);
	}

	/**
	 * Fetch a tenant-scoped CI artifact or cache object, enforcing tenant isolation.
	 */
	static async handlePrePrCiArtifact(
		request: Request,
		env: Env,
		_ctx: ExecutionContext,
		_context: RouteContext
	): Promise<Response> {
		const rawBody = await request.text();
		const signature = request.headers.get('X-Hub-Signature-256');
		let parsed: { tenantId?: string; repository?: string; key?: string };
		try {
			parsed = JSON.parse(rawBody);
		} catch {
			return GitHubWebhookController.createErrorResponse('Invalid JSON payload', 400);
		}
		const tenantId = parsed.tenantId?.trim().toLowerCase() || '';
		const key = parsed.key?.trim() || '';
		if (!tenantId || !key) {
			return GitHubWebhookController.createErrorResponse('tenantId and key are required', 400);
		}
		if (parsed.repository && parsed.repository.split('/')[0]?.trim().toLowerCase() !== tenantId) {
			return GitHubWebhookController.createErrorResponse('Forbidden: forged tenant identifier', 403);
		}

		const policy = await resolveTenantWebhookPolicy(env, tenantId, parsed.repository ?? null);
		if (!policy.webhookSecret?.trim()) {
			return GitHubWebhookController.createErrorResponse(
				`Webhook rejected: tenant policy is missing, invalid, or revoked (${policy.source})`,
				401
			);
		}
		if (!(await verifyGitHubSignature(rawBody, signature, policy.webhookSecret.trim()))) {
			return GitHubWebhookController.createErrorResponse('Invalid webhook signature', 401);
		}

		const allowedArtifactPrefix = `ci-artifacts/${tenantId}/`;
		const allowedCachePrefix = `ci-cache/${tenantId}/`;
		if (!key.startsWith(allowedArtifactPrefix) && !key.startsWith(allowedCachePrefix)) {
			return GitHubWebhookController.createErrorResponse(
				'Forbidden: cross-tenant artifact or cache access denied',
				403
			);
		}

		const r2 = (env as unknown as { TEMPLATES_BUCKET?: R2Bucket }).TEMPLATES_BUCKET;
		if (!r2) {
			return GitHubWebhookController.createErrorResponse('Artifact storage is not configured', 500);
		}
		const obj = await r2.get(key);
		if (!obj) {
			return GitHubWebhookController.createErrorResponse('Artifact or cache object not found', 404);
		}
		const content = await obj.text();
		return new Response(
			JSON.stringify({ success: true, data: { key, size: obj.size, content } }),
			{ status: 200, headers: { 'Content-Type': 'application/json' } }
		);
	}

	/**
	 * Operator-authorized tenant offboarding/purge endpoint.
	 * Protected strictly by operator GITHUB_WEBHOOK_SECRET HMAC signature.
	 */
	static async handleTenantPurge(
		request: Request,
		env: Env,
		_ctx: ExecutionContext,
		_context: RouteContext
	): Promise<Response> {
		const rawBody = await request.text();
		const signature = request.headers.get('X-Hub-Signature-256');
		const operatorSecret = (env as unknown as Record<string, string | undefined>).GITHUB_WEBHOOK_SECRET;
		if (!operatorSecret?.trim()) {
			return GitHubWebhookController.createErrorResponse('Operator secret is not configured', 500);
		}
		if (!(await verifyGitHubSignature(rawBody, signature, operatorSecret.trim()))) {
			return GitHubWebhookController.createErrorResponse('Invalid operator signature', 401);
		}

		let parsed: { tenantId?: string; activeRunIds?: string[] };
		try {
			parsed = JSON.parse(rawBody);
		} catch {
			return GitHubWebhookController.createErrorResponse('Invalid JSON payload', 400);
		}
		const tenantId = parsed.tenantId?.trim().toLowerCase() || '';
		if (!tenantId) {
			return GitHubWebhookController.createErrorResponse('tenantId is required', 400);
		}

		// Drain/terminate any caller-specified active Workflows for this tenant before final R2/KV purge
		const ciWorkflow = (env as unknown as { CI_WORKFLOW?: Workflow<VibeCiWorkflowParams> }).CI_WORKFLOW;
		const sandboxBinding = (env as unknown as { Sandbox?: any }).Sandbox;
		let terminatedWorkflows = 0;
		if (ciWorkflow && Array.isArray(parsed.activeRunIds)) {
			for (const runId of parsed.activeRunIds) {
				if (typeof runId === 'string' && runId.startsWith(`ci-${tenantId}-`)) {
					try {
						const instance = await ciWorkflow.get(runId);
						await instance.terminate();
						terminatedWorkflows++;
					} catch {
						// Workflow may already be complete
					}
					if (sandboxBinding) {
						try {
							const { getSandbox } = await import('@cloudflare/sandbox');
							await getSandbox(sandboxBinding, buildSandboxInstanceId(runId)).destroy();
						} catch {
							// Sandbox may already be destroyed
						}
					}
				}
			}
		}

		const result = await purgeTenantCiData(env, tenantId);
		return new Response(
			JSON.stringify({ success: true, data: { tenantId, purged: true, terminatedWorkflows, ...result } }),
			{ status: 200, headers: { 'Content-Type': 'application/json' } }
		);
	}
}
