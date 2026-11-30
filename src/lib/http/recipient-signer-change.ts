import type { RequestHandler } from '@sveltejs/kit';
import { z, type ZodType } from 'zod';
import type { RecipientSignerChangeApplicationPort } from '$lib/application/signing/recipient-signer-change';
import {
	isValidRecipientEmail,
	isValidRecipientName,
	isValidSignatureDisplayName
} from '$lib/domain/recipient-identity';
import type { PublishSignerChangeResult } from '$lib/ports/recipient-signer-change-store';
import { readRecipientSessionCookie } from '$lib/server/recipient-session';
import { readJsonBody, type JsonBodyResult } from './bounded-json-body';
import { boundEnvelopeId } from './envelope-binding';
import { signkitIdentifierSchema } from './identifier-schema';
import { problemResponse } from './problem';
import { recipientBearerToken, type RecipientHttpMode } from './recipient-bearer';

const MAX_BODY_BYTES: number = 4 * 1024;
const idSchema: ZodType<string> = signkitIdentifierSchema;
const bodySchema = z
	.object({
		envelopeId: idSchema,
		recipientId: idSchema,
		// The name reaches an email the sender did not write, so it is also held to
		// the plain-text rule (no control characters).
		name: z
			.string()
			.trim()
			.max(200)
			.refine(isValidRecipientName)
			.refine(isValidSignatureDisplayName),
		email: z.string().trim().max(320).refine(isValidRecipientEmail)
	})
	.strict();
const idempotencyKeySchema: ZodType<string> = z
	.string()
	.min(1)
	.max(200)
	.regex(/^[\x21-\x7E]+$/);

interface ResolverContext {
	platform?: Readonly<App.Platform>;
}

export type RecipientSignerChangeApplicationResolver = (
	context: ResolverContext
) =>
	| RecipientSignerChangeApplicationPort
	| null
	| Promise<RecipientSignerChangeApplicationPort | null>;

export type RecipientSessionUnsealer = (
	cookie: string,
	envelopeId: string
) => Promise<string | null>;

/**
 * Never writes a cookie: the old session is left inert, as for a reissued link,
 * so a late response cannot delete a session the replacement link just set.
 */
export function createRecipientSignerChangeHandler(
	resolveApplication: RecipientSignerChangeApplicationResolver,
	unsealSession: RecipientSessionUnsealer,
	mode: RecipientHttpMode = 'browser'
): RequestHandler {
	return async ({ cookies, platform, request, url }): Promise<Response> => {
		const instance: string = url.pathname;
		if (mode === 'browser' && request.headers.get('origin') !== url.origin) {
			return problem(
				instance,
				403,
				'cross-origin-recipient-command',
				'Cross-origin request denied',
				'Recipient commands must originate from this SignKit deployment.'
			);
		}
		const explicitToken: string | null = mode === 'bearer' ? recipientBearerToken(request) : null;
		if (mode === 'bearer' && explicitToken === null) return accessNotFound(instance);

		const idempotencyKey = idempotencyKeySchema.safeParse(request.headers.get('idempotency-key'));
		if (!idempotencyKey.success) {
			return problem(
				instance,
				400,
				'idempotency-key-required',
				'Valid Idempotency-Key required',
				'POST requests require one non-empty Idempotency-Key header.'
			);
		}
		if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get('content-type') ?? '')) {
			return problem(
				instance,
				415,
				'unsupported-media-type',
				'Unsupported media type',
				'Signer change commands require an application/json request body.'
			);
		}
		const body: JsonBodyResult = await readJsonBody(request, MAX_BODY_BYTES);
		if (!body.ok) {
			return body.reason === 'too_large'
				? problem(
						instance,
						413,
						'request-body-too-large',
						'Request body too large',
						`The request body must not exceed ${MAX_BODY_BYTES} bytes.`
					)
				: problem(
						instance,
						400,
						'invalid-json',
						'Invalid JSON',
						'The request body must be valid JSON.'
					);
		}
		const parsed = bodySchema.safeParse(body.value);
		const envelopeId: string | null = parsed.success
			? boundEnvelopeId(parsed.data.envelopeId, url.searchParams.get('envelopeId'))
			: null;
		if (!parsed.success || envelopeId === null) {
			return problem(
				instance,
				400,
				'invalid-recipient-signer-change-command',
				'Invalid signer change command',
				'The command must contain only a valid envelopeId, recipientId, name, and email.'
			);
		}

		let token: string | null = explicitToken;
		if (mode === 'browser') {
			const sealed: string | undefined = readRecipientSessionCookie(cookies, envelopeId);
			if (sealed === undefined) return accessNotFound(instance);
			try {
				token = await unsealSession(sealed, envelopeId);
			} catch {
				console.error(JSON.stringify({ event: 'recipient_signer_change_session_failed' }));
				return unavailable(instance);
			}
		}
		if (token === null) return accessNotFound(instance);

		try {
			const application: RecipientSignerChangeApplicationPort | null = await resolveApplication({
				platform
			});
			if (application === null) return unavailable(instance);
			return resultResponse(
				await application.change({
					token,
					expectedEnvelopeId: envelopeId,
					expectedRecipientId: parsed.data.recipientId,
					idempotencyKey: idempotencyKey.data,
					name: parsed.data.name,
					email: parsed.data.email
				}),
				instance
			);
		} catch {
			// The error could carry the new signer's name or address; log neither.
			console.error(JSON.stringify({ event: 'recipient_signer_change_failed' }));
			return unavailable(instance);
		}
	};
}

function resultResponse(result: PublishSignerChangeResult, instance: string): Response {
	switch (result.outcome) {
		case 'published':
		case 'replayed': {
			const headers: Headers = new Headers(securityHeaders({ 'content-type': 'application/json' }));
			if (result.outcome === 'replayed') headers.set('idempotency-replayed', 'true');
			return new Response(JSON.stringify({ signerChanged: result.result }), {
				status: 200,
				headers
			});
		}
		case 'not_found':
		case 'context_mismatch':
			return accessNotFound(instance);
		case 'not_allowed':
			return problem(
				instance,
				409,
				'signer-change-not-allowed',
				'Signer change not allowed',
				'The sender did not allow this request to be handed to someone else.'
			);
		case 'already_opened':
			return problem(
				instance,
				409,
				'signer-change-already-opened',
				'Request already opened',
				'The signer can be changed only before the documents are opened for signing.'
			);
		case 'limit_reached':
			return problem(
				instance,
				409,
				'signer-change-limit-reached',
				'Signer change limit reached',
				'This request has already been handed on the maximum number of times.'
			);
		case 'recipient_conflict':
			return problem(
				instance,
				409,
				'signer-change-recipient-conflict',
				'Signer cannot be assigned',
				'This email address cannot be assigned to this request.'
			);
		case 'delivery_in_flight':
			return problem(
				instance,
				409,
				'signer-change-delivery-in-flight',
				'Invitation delivery in progress',
				'An invitation delivery is currently in progress. Retry the command shortly.',
				{ 'retry-after': '1' }
			);
		case 'idempotency_conflict':
			return problem(
				instance,
				409,
				'signer-change-idempotency-conflict',
				'Idempotency key conflict',
				'The Idempotency-Key was already used for a different signer change command.'
			);
		case 'audit_conflict':
			return problem(
				instance,
				409,
				'audit-head-conflict',
				'Audit head conflict',
				'Another envelope command changed the audit head before the change was recorded.',
				{ 'retry-after': '1' }
			);
		case 'integrity_error':
			return problem(
				instance,
				503,
				'signer-change-integrity-error',
				'Signer change integrity check failed',
				'The command could not prove a consistent recipient and audit state.'
			);
	}
}

function accessNotFound(instance: string): Response {
	return problem(
		instance,
		404,
		'recipient-access-not-found',
		'Recipient access not found',
		'No active recipient access was found.'
	);
}

function unavailable(instance: string): Response {
	return problem(
		instance,
		503,
		'recipient-signer-change-unavailable',
		'Signer change service unavailable',
		'The signer change could not be recorded.'
	);
}

function problem(
	instance: string,
	status: number,
	type: string,
	title: string,
	detail: string,
	headers: Record<string, string> = {}
): Response {
	return problemResponse(
		{ type: `urn:signkit:problem:${type}`, title, status, detail, instance },
		securityHeaders(headers)
	);
}

function securityHeaders(additional: Record<string, string> = {}): Record<string, string> {
	return {
		'cache-control': 'no-store',
		'referrer-policy': 'no-referrer',
		vary: 'Cookie, Origin',
		'x-content-type-options': 'nosniff',
		...additional
	};
}
