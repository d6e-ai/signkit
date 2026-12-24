import type { RequestHandler } from './$types';
import {
	resolveRecipientBrandingLogo,
	type RecipientBrandingLogoAsset
} from '$lib/server/recipient-branding';

/**
 * Same-origin proxy for the OEM logo resolved from D6E Auth. Serving the logo
 * from this origin keeps recipient pages inside the strict `img-src 'self'
 * data:` CSP and ensures recipient browsers never contact external hosts.
 */
export const GET: RequestHandler = async ({ platform }): Promise<Response> => {
	const asset: RecipientBrandingLogoAsset | null = await resolveRecipientBrandingLogo({ platform });
	if (asset === null) {
		return new Response(null, {
			status: 404,
			headers: {
				'cache-control': 'no-store',
				'x-content-type-options': 'nosniff'
			}
		});
	}

	const copy: Uint8Array<ArrayBuffer> = new Uint8Array(asset.bytes.byteLength);
	copy.set(asset.bytes);

	return new Response(copy, {
		status: 200,
		headers: {
			'content-type': asset.contentType,
			'cache-control': 'public, max-age=300',
			'content-security-policy': "default-src 'none'; sandbox; frame-ancestors 'none'",
			'x-content-type-options': 'nosniff'
		}
	});
};
