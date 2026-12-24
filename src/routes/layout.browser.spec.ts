import { createRawSnippet } from 'svelte';
import { describe, expect, it } from 'vitest';
import { render } from 'vitest-browser-svelte';
import RootLayout from './+layout.svelte';
import type { LayoutProps } from './$types';

function emptyChildren(): LayoutProps['children'] {
	return createRawSnippet(() => ({
		render: () => '<div>workspace</div>'
	}));
}

function layoutProps(branding: LayoutProps['data']['branding']): LayoutProps {
	return {
		data: { branding },
		params: {},
		children: emptyChildren()
	};
}

describe('recipient layout branding in browser', () => {
	it('renders default SignKit branding with no logo when branding is null', async () => {
		const screen = await render(RootLayout, layoutProps(null));
		await expect.element(screen.getByText('SignKit')).toBeVisible();
		expect(screen.container.querySelector('header img')).toBeNull();
		expect(document.title).toBe('SignKit');
	});

	it('renders OEM brand name and no-referrer logo image, and hides the logo if image loading fails', async () => {
		const logoUrl: string = `${window.location.origin}/favicon.svg`;
		const screen = await render(RootLayout, layoutProps({ name: 'パートナー電子契約', logoUrl }));

		await expect.element(screen.getByText('パートナー電子契約')).toBeVisible();
		expect(document.title).toBe('パートナー電子契約');

		const image: HTMLImageElement | null = screen.container.querySelector('header img');
		expect(image).not.toBeNull();
		expect(image?.getAttribute('src')).toBe(logoUrl);
		expect(image?.getAttribute('alt')).toBe('');
		expect(image?.getAttribute('referrerpolicy')).toBe('no-referrer');

		// Simulate an upstream image outage: the broken <img> is removed while the brand text remains.
		image?.dispatchEvent(new Event('error'));
		await expect.element(screen.getByText('パートナー電子契約')).toBeVisible();
		expect(screen.container.querySelector('header img')).toBeNull();
	});
});
