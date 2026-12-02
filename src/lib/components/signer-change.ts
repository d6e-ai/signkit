import { defaultNewIdempotencyKey, parseProblemResponse } from '$lib/client/http-problem';
import { isValidNewSignerName, isValidRecipientEmail } from '$lib/domain/recipient-identity';

export interface SignerChangeDraft {
	name: string;
	email: string;
}

export type SignerChangeOutcome =
	/** The new signer was recorded; the current link no longer works. */
	| 'changed'
	/** The name or address is not accepted; the signer can correct it. */
	| 'invalid'
	/** The address cannot be used; the signer can enter another one. */
	| 'recipient_conflict'
	/** This request can no longer be handed on; signing it is still possible. */
	| 'not_available'
	/** The link no longer works, perhaps because an earlier attempt succeeded. */
	| 'link_closed'
	/** Nothing is known to have happened; the same attempt may be repeated. */
	| 'retry';

export function isValidSignerChangeDraft(draft: SignerChangeDraft): boolean {
	return isValidNewSignerName(draft.name.trim()) && isValidRecipientEmail(draft.email.trim());
}

export interface SignerChangeClientOptions {
	envelopeId: string;
	recipientId: string;
	fetch?: typeof fetch;
	newIdempotencyKey?: () => string;
}

/**
 * Repeating the same name and address reuses one Idempotency-Key, so a retry
 * after a lost response is a replay; changing either is a new command.
 */
export function createSignerChangeClient({
	envelopeId,
	recipientId,
	fetch: customFetch,
	newIdempotencyKey = defaultNewIdempotencyKey
}: SignerChangeClientOptions): {
	change(draft: SignerChangeDraft): Promise<SignerChangeOutcome>;
} {
	const path: string = '/api/v1/signing/signer-change';
	let attempt: { name: string; email: string; key: string } | null = null;

	return {
		async change(draft: SignerChangeDraft): Promise<SignerChangeOutcome> {
			const name: string = draft.name.trim();
			const email: string = draft.email.trim();
			if (attempt === null || attempt.name !== name || attempt.email !== email) {
				attempt = { name, email, key: newIdempotencyKey() };
			}
			let response: Response;
			try {
				response = await (customFetch ?? fetch)(path, {
					method: 'POST',
					credentials: 'same-origin',
					headers: { 'content-type': 'application/json', 'idempotency-key': attempt.key },
					body: JSON.stringify({ envelopeId, recipientId, name, email })
				});
			} catch {
				return 'retry';
			}
			if (response.ok) {
				return (await isExpectedReceipt(response, envelopeId, recipientId)) ? 'changed' : 'retry';
			}
			if (response.status === 404) return 'link_closed';
			if (response.status === 400) return 'invalid';
			if (response.status !== 409) return 'retry';
			if (response.headers.has('retry-after')) return 'retry';
			const { type } = await parseProblemResponse(response, path);
			if (type === 'urn:signkit:problem:signer-change-recipient-conflict') {
				return 'recipient_conflict';
			}
			return 'not_available';
		}
	};
}

async function isExpectedReceipt(
	response: Response,
	envelopeId: string,
	recipientId: string
): Promise<boolean> {
	try {
		const body = (await response.json()) as {
			signerChanged?: { envelopeId?: unknown; recipientId?: unknown };
		};
		return (
			body.signerChanged?.envelopeId === envelopeId &&
			body.signerChanged.recipientId === recipientId
		);
	} catch {
		return false;
	}
}
