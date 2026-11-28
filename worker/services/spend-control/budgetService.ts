/**
 * Spend Control Pack & AgentGateway Budget Reservation, Enforcement, and Settlement.
 * Complies with the Always Available, Zero Idle Compute Standard.
 */

export interface BudgetReservationRequest {
	tenantId: string;
	taskId: string;
	maxCostUsd: number;
}

export interface BudgetReservationResult {
	success: boolean;
	reservationId: string;
	reservedUsd: number;
	remainingBudgetUsd: number;
	error?: string;
}

export interface BudgetSettlementRequest {
	tenantId: string;
	reservationId: string;
	actualCostUsd: number;
}

export interface BudgetSettlementResult {
	success: boolean;
	settledUsd: number;
	totalSpentUsd: number;
	remainingBudgetUsd: number;
}

export class SpendControlBudgetService {
	private static readonly DEFAULT_TENANT_BUDGET_USD = 10.0; // Default safety budget per tenant
	private static readonly RESERVATION_TTL_SECONDS = 3600; // 1 hour expiration for reservations

	/**
	 * Reserve budget for an autonomous engineering task before execution starts.
	 * Transactional DO storage guarantees atomic reservation across concurrent tasks.
	 */
	static async reserveBudget(
		env: Env,
		req: BudgetReservationRequest
	): Promise<BudgetReservationResult> {
		if (env.DORateLimitStore) {
			const stub = (env.DORateLimitStore as any).getByName(`spend:${req.tenantId}`);
			return await stub.reserveBudget(
				req.tenantId,
				req.taskId,
				req.maxCostUsd,
				SpendControlBudgetService.DEFAULT_TENANT_BUDGET_USD
			);
		}

		// Fallback for test environments without DO binding
		const kv = (env as unknown as { VibecoderStore?: KVNamespace }).VibecoderStore;
		const tenantKey = `spend:tenant:${req.tenantId}:balance`;

		let currentSpent = 0;
		if (kv) {
			const record = await kv.get(tenantKey);
			if (record) {
				currentSpent = parseFloat(record) || 0;
			}
		}

		const budgetLimit = SpendControlBudgetService.DEFAULT_TENANT_BUDGET_USD;
		if (currentSpent + req.maxCostUsd > budgetLimit) {
			return {
				success: false,
				reservationId: '',
				reservedUsd: 0,
				remainingBudgetUsd: Math.max(0, budgetLimit - currentSpent),
				error: `Spend control policy violation: Budget limit ($${budgetLimit.toFixed(2)}) exceeded for tenant ${req.tenantId}. Current spend: $${currentSpent.toFixed(4)}, requested: $${req.maxCostUsd.toFixed(4)}.`,
			};
		}

		const reservationId = `res_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
		if (kv) {
			const resKey = `spend:reservation:${reservationId}`;
			await kv.put(
				resKey,
				JSON.stringify({
					tenantId: req.tenantId,
					taskId: req.taskId,
					reservedUsd: req.maxCostUsd,
					timestamp: Date.now(),
				}),
				{ expirationTtl: SpendControlBudgetService.RESERVATION_TTL_SECONDS }
			);
		}

		return {
			success: true,
			reservationId,
			reservedUsd: req.maxCostUsd,
			remainingBudgetUsd: budgetLimit - currentSpent - req.maxCostUsd,
		};
	}

	/**
	 * Settle budget upon task completion based on verified inference and compute costs.
	 */
	static async settleBudget(
		env: Env,
		req: BudgetSettlementRequest
	): Promise<BudgetSettlementResult> {
		if (env.DORateLimitStore) {
			const stub = (env.DORateLimitStore as any).getByName(`spend:${req.tenantId}`);
			return await stub.settleBudget(
				req.tenantId,
				req.reservationId,
				req.actualCostUsd,
				SpendControlBudgetService.DEFAULT_TENANT_BUDGET_USD
			);
		}

		// Fallback for test environments without DO binding
		const kv = (env as unknown as { VibecoderStore?: KVNamespace }).VibecoderStore;
		const tenantKey = `spend:tenant:${req.tenantId}:balance`;

		let currentSpent = 0;
		if (kv) {
			const record = await kv.get(tenantKey);
			if (record) {
				currentSpent = parseFloat(record) || 0;
			}
			const newSpent = currentSpent + req.actualCostUsd;
			await kv.put(tenantKey, newSpent.toString());

			// Clear reservation
			await kv.delete(`spend:reservation:${req.reservationId}`);
			currentSpent = newSpent;
		} else {
			currentSpent += req.actualCostUsd;
		}

		const budgetLimit = SpendControlBudgetService.DEFAULT_TENANT_BUDGET_USD;
		return {
			success: true,
			settledUsd: req.actualCostUsd,
			totalSpentUsd: currentSpent,
			remainingBudgetUsd: Math.max(0, budgetLimit - currentSpent),
		};
	}
}
