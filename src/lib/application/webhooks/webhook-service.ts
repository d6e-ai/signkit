import { newUuidV7, type UuidV7Generator } from '$lib/ids/uuid-v7';
import {
	DEFAULT_WEBHOOK_LIST_LIMIT,
	MAX_WEBHOOK_LIST_LIMIT,
	boundWebhookClaimLimit,
	type CreateWebhookEndpointResult,
	type WebhookDeliveryLogPage,
	type WebhookEndpointMetadata,
	type WebhookListPage,
	type WebhookOutboxRow,
	type WebhookStore
} from '$lib/ports/webhook-store';
import { newOpaqueToken } from '$lib/security/opaque-token';
import {
	WEBHOOK_CLAIM_LEASE_MS,
	WEBHOOK_MAX_ATTEMPTS,
	WEBHOOK_MAX_DESCRIPTION_LENGTH,
	WEBHOOK_MAX_PAYLOAD_BYTES,
	WEBHOOK_MAX_URL_LENGTH,
	WEBHOOK_RETRY_BASE_DELAY_MS,
	WEBHOOK_RETRY_EXPONENT_CAP,
	WEBHOOK_RETRY_MAX_DELAY_MS,
	canonicalizeWebhookEvents,
	issueWebhookSecret,
	signWebhookPayload
} from '$lib/security/webhook';
import { cappedExponentialBackoffMs } from '$lib/ports/capped-exponential-backoff';
import {
	WebhookTargetRejectedError,
	assertWebhookHttpsUrl,
	assertWebhookTargetSafe,
	createDrainBatchDnsCache,
	type WebhookDnsResolver
} from '$lib/security/webhook-url';
import {
	assertWebhookHostAllowed,
	WebhookHostNotAllowedError,
	type WebhookHostPolicy
} from '$lib/security/webhook-allowed-hosts';
import type { WebhookSigningSecretSealer } from '$lib/security/webhook-signing-secret';

const MAX_CREDENTIAL_ATTEMPTS: number = 3;
/**
 * The redirect statuses of the Fetch standard. A refused redirect is recorded as
 * a retryable `network_error` without a status, the result `redirect: 'error'`
 * gives for exactly these statuses.
 */
const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

export class InvalidWebhookRequestError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'InvalidWebhookRequestError';
	}
}

export interface WebhookRequestActor {
	id: string;
}

export interface CreateWebhookInput {
	idempotencyKey: string;
	url: string;
	description: string | null;
	events: readonly string[];
}

export type CreateWebhookResult =
	| { outcome: 'created'; endpoint: WebhookEndpointMetadata; secret: string }
	| { outcome: 'replayed'; endpoint: WebhookEndpointMetadata }
	| { outcome: 'conflict' }
	| { outcome: 'limit_exceeded' };

export type RevokeWebhookResult =
	| { outcome: 'revoked' | 'replayed'; endpoint: WebhookEndpointMetadata }
	| { outcome: 'conflict' }
	| { outcome: 'not_found' };

export interface WebhookDeliveryBatchResult {
	claimed: number;
	delivered: number;
	retried: number;
	failed: number;
}

export interface WebhookApplicationPort {
	createEndpoint(
		actor: WebhookRequestActor,
		input: CreateWebhookInput
	): Promise<CreateWebhookResult>;
	listEndpoints(
		actor: WebhookRequestActor,
		query: { cursor: string | null; limit: number }
	): Promise<WebhookListPage>;
	getEndpoint(
		actor: WebhookRequestActor,
		webhookId: string
	): Promise<WebhookEndpointMetadata | null>;
	revokeEndpoint(
		actor: WebhookRequestActor,
		webhookId: string,
		idempotencyKey: string
	): Promise<RevokeWebhookResult>;
	listDeliveryLogs(
		actor: WebhookRequestActor,
		webhookId: string,
		query: { cursor: string | null; limit: number }
	): Promise<WebhookDeliveryLogPage | null>;
	drainPendingDeliveries(limit: number): Promise<WebhookDeliveryBatchResult>;
}

export type WebhookAllowedHostsResolver = () => WebhookHostPolicy | null;

export class WebhookApplication implements WebhookApplicationPort {
	readonly #store: WebhookStore;
	readonly #sealer: WebhookSigningSecretSealer;
	readonly #newId: UuidV7Generator;
	readonly #now: () => Date;
	readonly #dispatch: typeof dispatchWebhook;
	readonly #resolveAllowedHosts: WebhookAllowedHostsResolver;

	constructor(
		store: WebhookStore,
		sealer: WebhookSigningSecretSealer,
		options: {
			newId?: UuidV7Generator;
			now?: () => Date;
			dispatch?: typeof dispatchWebhook;
			/**
			 * Deployer host policy resolver, supplied by the runtime layer from
			 * `SIGNKIT_WEBHOOK_ALLOWED_HOSTS` and re-evaluated on every
			 * creation and delivery attempt.
			 */
			allowedHostsResolver?: WebhookAllowedHostsResolver;
			/**
			 * Explicit test-only injection of a fixed policy. Production code
			 * must use `allowedHostsResolver`; passing a static policy from
			 * production call sites would freeze the allowlist and bypass
			 * re-evaluation, so this option exists for specs only.
			 */
			allowedHostsPolicyForTests?: WebhookHostPolicy | null;
		} = {}
	) {
		this.#store = store;
		this.#sealer = sealer;
		this.#newId = options.newId ?? newUuidV7;
		this.#now = options.now ?? ((): Date => new Date());
		this.#dispatch = options.dispatch ?? dispatchWebhook;
		this.#resolveAllowedHosts =
			options.allowedHostsResolver ?? (() => options.allowedHostsPolicyForTests ?? null);
	}

	async createEndpoint(
		actor: WebhookRequestActor,
		input: CreateWebhookInput
	): Promise<CreateWebhookResult> {
		const url: URL = assertWebhookHttpsUrl(input.url);
		if (url.href.length > WEBHOOK_MAX_URL_LENGTH) {
			throw new InvalidWebhookRequestError('Webhook URL exceeds the allowed length');
		}
		// Deployer allowlist is enforced before any durable write. An absent,
		// empty, or invalid configuration denies creation by default.
		assertWebhookHostAllowed(url.hostname, this.#resolveAllowedHosts());
		const description: string | null = normalizeDescription(input.description);
		const events: readonly string[] = canonicalizeWebhookEvents(input.events);
		const eventsJson: string = JSON.stringify(events);
		const requestFingerprint: string = await sha256(
			JSON.stringify({ url: url.href, description, events })
		);
		const createdAt: string = this.#now().toISOString();

		for (let attempt = 0; attempt < MAX_CREDENTIAL_ATTEMPTS; attempt += 1) {
			const issued = await issueWebhookSecret();
			const endpointId: string = this.#newId();
			const sealed = await this.#sealer.seal(issued.secret, {
				endpointId
			});
			const result: CreateWebhookEndpointResult = await this.#store.createEndpoint({
				id: endpointId,
				actorId: actor.id,
				idempotencyKey: input.idempotencyKey,
				requestFingerprint,
				url: url.href,
				description,
				eventsJson,
				secretHash: issued.secretHash,
				signingSecret: sealed.sealedSigningSecret,
				sealingKeyId: sealed.sealingKeyId,
				secretPrefix: issued.secretPrefix,
				createdAt
			});
			if (result.outcome === 'created') {
				return { outcome: 'created', endpoint: result.endpoint, secret: issued.secret };
			}
			if (result.outcome === 'replayed') {
				return { outcome: 'replayed', endpoint: result.endpoint };
			}
			if (result.outcome === 'conflict' || result.outcome === 'limit_exceeded') {
				return { outcome: result.outcome };
			}
		}
		throw new Error('Webhook secret issuance exhausted');
	}

	listEndpoints(
		actor: WebhookRequestActor,
		query: { cursor: string | null; limit: number }
	): Promise<WebhookListPage> {
		return this.#store.listEndpoints({
			cursor: query.cursor,
			limit: boundListLimit(query.limit)
		});
	}

	getEndpoint(
		actor: WebhookRequestActor,
		webhookId: string
	): Promise<WebhookEndpointMetadata | null> {
		return this.#store.getEndpoint(webhookId);
	}

	revokeEndpoint(
		actor: WebhookRequestActor,
		webhookId: string,
		idempotencyKey: string
	): Promise<RevokeWebhookResult> {
		return sha256(JSON.stringify({ webhookId })).then(
			(requestFingerprint: string): Promise<RevokeWebhookResult> =>
				this.#store.revokeEndpoint({
					webhookId,
					actorId: actor.id,
					idempotencyKey,
					requestFingerprint,
					revokedAt: this.#now().toISOString()
				})
		);
	}

	async listDeliveryLogs(
		actor: WebhookRequestActor,
		webhookId: string,
		query: { cursor: string | null; limit: number }
	): Promise<WebhookDeliveryLogPage | null> {
		const endpoint: WebhookEndpointMetadata | null = await this.#store.getEndpoint(webhookId);
		if (endpoint === null) return null;
		return this.#store.listDeliveryLogs(webhookId, {
			cursor: query.cursor,
			limit: boundListLimit(query.limit)
		});
	}

	async drainPendingDeliveries(limit: number): Promise<WebhookDeliveryBatchResult> {
		const claimedAt: Date = this.#now();
		const claimedAtIso: string = claimedAt.toISOString();
		const staleBefore: string = new Date(
			claimedAt.valueOf() - WEBHOOK_CLAIM_LEASE_MS
		).toISOString();
		await this.#resealStaleSecrets(boundWebhookClaimLimit(limit));
		const rows: readonly WebhookOutboxRow[] = await this.#store.claimPendingDeliveries({
			claimToken: newOpaqueToken(),
			claimedAt: claimedAtIso,
			staleBefore,
			limit: boundWebhookClaimLimit(limit)
		});
		let delivered = 0;
		let retried = 0;
		let failed = 0;
		const resolveAddresses: WebhookDnsResolver = createDrainBatchDnsCache();
		for (const row of rows) {
			// The policy resolver runs per row so every delivery attempt
			// re-evaluates the current deployer configuration.
			const outcome = await this.#deliverOne(
				row,
				claimedAt,
				resolveAddresses,
				this.#resolveAllowedHosts()
			);
			if (outcome === 'delivered') delivered += 1;
			else if (outcome === 'retried') retried += 1;
			else failed += 1;
		}
		return { claimed: rows.length, delivered, retried, failed };
	}

	async #resealStaleSecrets(limit: number): Promise<void> {
		const activeKeyId: string = await this.#sealer.currentSealingKeyId();
		const rows = await this.#store.listStaleSigningSecrets(activeKeyId, limit);
		for (const row of rows) {
			try {
				const plaintext: string = await this.#sealer.open(
					row.signingSecret,
					{ endpointId: row.endpointId },
					row.sealingKeyId
				);
				const sealed = await this.#sealer.reseal(plaintext, {
					endpointId: row.endpointId
				});
				await this.#store.resealSigningSecret({
					endpointId: row.endpointId,
					previousSealingKeyId: row.sealingKeyId,
					signingSecret: sealed.sealedSigningSecret,
					sealingKeyId: sealed.sealingKeyId
				});
			} catch {
				continue;
			}
		}
	}

	async #deliverOne(
		row: WebhookOutboxRow,
		claimedAt: Date,
		resolveAddresses: WebhookDnsResolver,
		allowedHosts: WebhookHostPolicy | null
	): Promise<'delivered' | 'retried' | 'failed'> {
		const timestamp: string = String(Math.floor(claimedAt.valueOf() / 1000));
		try {
			// The deployer allowlist is re-evaluated on every delivery attempt,
			// before any DNS or network work, so endpoints created under an
			// older policy cannot outlive a tightened configuration. The DNS
			// public-address checks below still run on every attempt.
			assertWebhookHostAllowed(hostnameOf(row.endpointUrl), allowedHosts);
			if (new TextEncoder().encode(row.payloadJson).byteLength > WEBHOOK_MAX_PAYLOAD_BYTES) {
				await this.#store.failDelivery({
					endpointId: row.endpointId,
					auditEventId: row.auditEventId,
					claimToken: row.claimToken,
					failedAt: claimedAt.toISOString(),
					retryable: false,
					nextAvailableAt: claimedAt.toISOString(),
					errorCode: 'payload_too_large',
					httpStatus: null
				});
				return 'failed';
			}
			const secret: string = await this.#sealer.open(
				row.signingSecret,
				{ endpointId: row.endpointId },
				row.sealingKeyId
			);
			const result = await this.#dispatch(
				{
					url: row.endpointUrl,
					secret,
					timestamp,
					body: row.payloadJson,
					eventType: row.eventType,
					endpointId: row.endpointId,
					auditEventId: row.auditEventId
				},
				resolveAddresses
			);
			if (result.ok) {
				await this.#store.completeDelivery({
					endpointId: row.endpointId,
					auditEventId: row.auditEventId,
					claimToken: row.claimToken,
					deliveredAt: claimedAt.toISOString(),
					httpStatus: result.status
				});
				return 'delivered';
			}
			const retryable: boolean = result.retryable && row.attempts < WEBHOOK_MAX_ATTEMPTS;
			const delayMs: number = cappedExponentialBackoffMs(
				row.attempts,
				WEBHOOK_RETRY_BASE_DELAY_MS,
				WEBHOOK_RETRY_MAX_DELAY_MS,
				WEBHOOK_RETRY_EXPONENT_CAP
			);
			await this.#store.failDelivery({
				endpointId: row.endpointId,
				auditEventId: row.auditEventId,
				claimToken: row.claimToken,
				failedAt: claimedAt.toISOString(),
				retryable,
				nextAvailableAt: new Date(claimedAt.valueOf() + delayMs).toISOString(),
				errorCode: result.errorCode,
				httpStatus: result.status
			});
			return retryable ? 'retried' : 'failed';
		} catch (error: unknown) {
			const notAllowed: boolean = error instanceof WebhookHostNotAllowedError;
			const rejected: boolean = error instanceof WebhookTargetRejectedError;
			await this.#store.failDelivery({
				endpointId: row.endpointId,
				auditEventId: row.auditEventId,
				claimToken: row.claimToken,
				failedAt: claimedAt.toISOString(),
				retryable: !rejected && row.attempts < WEBHOOK_MAX_ATTEMPTS,
				nextAvailableAt: new Date(claimedAt.valueOf() + WEBHOOK_RETRY_BASE_DELAY_MS).toISOString(),
				errorCode: notAllowed ? 'host_not_allowed' : rejected ? 'ssrf_rejected' : 'dispatch_failed',
				httpStatus: null
			});
			return rejected || row.attempts >= WEBHOOK_MAX_ATTEMPTS ? 'failed' : 'retried';
		}
	}
}

export interface WebhookDispatchRequest {
	url: string;
	secret: string;
	timestamp: string;
	body: string;
	eventType: string;
	endpointId: string;
	auditEventId: string;
}

export async function dispatchWebhook(
	request: WebhookDispatchRequest,
	resolveAddresses?: WebhookDnsResolver,
	resolveAllowedHosts?: WebhookAllowedHostsResolver
): Promise<
	| { ok: true; status: number }
	| { ok: false; retryable: boolean; status: number | null; errorCode: string }
> {
	if (resolveAllowedHosts !== undefined) {
		assertWebhookHostAllowed(hostnameOf(request.url), resolveAllowedHosts());
	}
	await assertWebhookTargetSafe(request.url, resolveAddresses);
	const signature: string = await signWebhookPayload(
		request.secret,
		request.timestamp,
		request.body
	);
	let response: Response;
	try {
		response = await fetch(request.url, {
			method: 'POST',
			// Never followed, so the signed payload stays on the checked host: a 3xx
			// is returned as is and handled as a failure below. (Cloudflare Workers
			// rejects `redirect: 'error'` before sending the request.)
			redirect: 'manual',
			headers: {
				'content-type': 'application/json',
				'signkit-event': request.eventType,
				'signkit-webhook-id': request.endpointId,
				'signkit-delivery-id': request.auditEventId,
				'signkit-webhook-timestamp': request.timestamp,
				'signkit-webhook-signature': signature
			},
			body: request.body,
			signal: AbortSignal.timeout(10_000)
		});
	} catch {
		return { ok: false, retryable: true, status: null, errorCode: 'network_error' };
	}
	if (REDIRECT_STATUSES.has(response.status)) {
		await response.body?.cancel().catch((): void => undefined);
		return { ok: false, retryable: true, status: null, errorCode: 'network_error' };
	}
	if (response.status >= 200 && response.status < 300) {
		return { ok: true, status: response.status };
	}
	const retryable: boolean =
		response.status === 408 || response.status === 429 || response.status >= 500;
	return {
		ok: false,
		retryable,
		status: response.status,
		errorCode: `http_${response.status}`
	};
}

function boundListLimit(limit: number): number {
	if (!Number.isSafeInteger(limit) || limit < 1) return DEFAULT_WEBHOOK_LIST_LIMIT;
	return Math.min(limit, MAX_WEBHOOK_LIST_LIMIT);
}

/**
 * Best-effort hostname extraction for stored endpoint URLs. Rows written
 * before allowlist enforcement (or with since-tightened hosts) must still
 * fail closed through the policy check rather than throwing a `TypeError`
 * that would look like a retryable dispatch failure.
 */
function hostnameOf(raw: string): string {
	try {
		return new URL(raw).hostname;
	} catch {
		return '';
	}
}

function normalizeDescription(value: string | null): string | null {
	if (value === null) return null;
	const trimmed: string = value.trim();
	if (trimmed.length === 0) return null;
	if (trimmed.length > WEBHOOK_MAX_DESCRIPTION_LENGTH) {
		throw new InvalidWebhookRequestError('Webhook description exceeds the allowed length');
	}
	return trimmed;
}

async function sha256(value: string): Promise<string> {
	const digest: ArrayBuffer = await crypto.subtle.digest(
		'SHA-256',
		new TextEncoder().encode(value)
	);
	return Array.from(new Uint8Array(digest), (byte: number): string =>
		byte.toString(16).padStart(2, '0')
	).join('');
}
