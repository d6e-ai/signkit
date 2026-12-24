import type { RequestHandler } from './$types';
import {
	resolveRecipientBrandingLogo,
	type RecipientBrandingLogo
} from '$lib/server/recipient-branding';

/**
 * Same-origin proxy for the OEM logo resolved from D6E Auth. Serving the logo
 * from this origin keeps recipient pages inside the strict `img-src 'self'
 * data:` CSP and ensures recipient browsers never contact external hosts.
 *
 * `v` names the logo the page was rendered with. Just after a logo change this
 * process can still hold the other version: that image is served, but must not
 * be stored by browsers or shared caches under a path that names another logo.
 */
export const GET: RequestHandler = async ({ platform, url }): Promise<Response> => {
	const logo: RecipientBrandingLogo | null = await resolveRecipientBrandingLogo({ platform });
	if (logo === null) {
		return new Response(null, {
			status: 404,
			headers: {
				'cache-control': 'no-store',
				'x-content-type-options': 'nosniff'
			}
		});
	}

	const copy: Uint8Array<ArrayBuffer> = new Uint8Array(logo.bytes.byteLength);
	copy.set(logo.bytes);
	const isRequestedVersion: boolean = url.searchParams.get('v') === logo.version;

	return new Response(copy, {
		status: 200,
		headers: {
			'content-type': logo.contentType,
			'cache-control': isRequestedVersion ? 'public, max-age=300' : 'no-store',
			'content-security-policy': "default-src 'none'; sandbox; frame-ancestors 'none'",
			'x-content-type-options': 'nosniff'
		}
	});
};
