import { resolveRecipientSignerChangeApplication } from '$lib/application/signing/runtime';
import { createRecipientSignerChangeHandler } from '$lib/http/recipient-signer-change';
import { unsealRecipientSession } from '$lib/server/recipient-session';

export const POST = createRecipientSignerChangeHandler(
	resolveRecipientSignerChangeApplication,
	unsealRecipientSession,
	'bearer'
);
