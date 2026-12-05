import { Hono } from 'hono';
import { GitHubWebhookController } from '../controllers/githubWebhook/controller';
import { AppEnv } from '../../types/appenv';
import { adaptController } from '../honoAdapter';
import { AuthConfig, setAuthLevel } from '../../middleware/auth/routeAuth';

/**
 * Setup GitHub Webhook ingestion routes.
 * Public route verified via optional X-Hub-Signature-256 HMAC secret.
 */
export function setupGitHubWebhookRoutes(app: Hono<AppEnv>): void {
	app.post(
		'/api/webhooks/github',
		setAuthLevel(AuthConfig.public),
		adaptController(GitHubWebhookController, GitHubWebhookController.handleWebhook)
	);
	app.post(
		'/api/webhooks/github/ci',
		setAuthLevel(AuthConfig.public),
		adaptController(GitHubWebhookController, GitHubWebhookController.handlePrePrCi)
	);
	app.post(
		'/api/webhooks/github/ci/status',
		setAuthLevel(AuthConfig.public),
		adaptController(GitHubWebhookController, GitHubWebhookController.handlePrePrCiStatus)
	);
	app.post(
		'/api/webhooks/github/ci/cancel',
		setAuthLevel(AuthConfig.public),
		adaptController(GitHubWebhookController, GitHubWebhookController.handlePrePrCiCancel)
	);
	app.post(
		'/api/webhooks/github/ci/artifact',
		setAuthLevel(AuthConfig.public),
		adaptController(GitHubWebhookController, GitHubWebhookController.handlePrePrCiArtifact)
	);
	app.post(
		'/api/webhooks/github/ci/tenant/purge',
		setAuthLevel(AuthConfig.public),
		adaptController(GitHubWebhookController, GitHubWebhookController.handleTenantPurge)
	);
}
