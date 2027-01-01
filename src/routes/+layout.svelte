<script lang="ts">
	import { ModeWatcher } from 'mode-watcher';
	import LanguageSwitch from '$lib/components/language-switch.svelte';
	import NavigationProgress from '$lib/components/navigation-progress.svelte';
	import ThemeSwitch from '$lib/components/theme-switch.svelte';
	import * as Tooltip from '$lib/components/ui/tooltip';
	import './layout.css';
	import * as m from '$lib/paraglide/messages';
	import type { LayoutProps } from './$types';

	// Every page this server renders is a recipient page (signing and the
	// completed-document view); operators use the d6e console.
	let { data, children }: LayoutProps = $props();

	const brandName: string = $derived(data.branding?.name ?? m.app_name());
	const logoUrl: string | null = $derived(data.branding?.logoUrl ?? null);
	let failedLogoUrl: string | null = $state(null);
	let logoElement: HTMLImageElement | null = $state(null);
	const showLogo: boolean = $derived(logoUrl !== null && failedLogoUrl !== logoUrl);

	// Attach the error listener via $effect rather than a template attribute or
	// action on <img>, because Svelte 5 SSR injects inline `onload`/`onerror`
	// attributes for those, which violates the strict `script-src 'self'` CSP.
	$effect(() => {
		const element: HTMLImageElement | null = logoElement;
		const currentUrl: string | null = logoUrl;
		if (element === null || currentUrl === null) return;
		const markFailed = (): void => {
			failedLogoUrl = currentUrl;
		};
		element.addEventListener('error', markFailed);
		if (element.complete && element.naturalWidth === 0) {
			markFailed();
		}
		return () => {
			element.removeEventListener('error', markFailed);
		};
	});
</script>

<svelte:head>
	<link rel="icon" type="image/svg+xml" href="/favicon.svg" />
	<title>{brandName}</title>
	<meta name="description" content="Electronic signature workspace." />
</svelte:head>

<!-- Applies the stored theme before paint, so a dark-mode reader does not get a
     white flash on every navigation. -->
<ModeWatcher />

<Tooltip.Provider>
	<div class="min-h-svh bg-muted/25">
		<!-- Header contents share the same container as the page body, so the
		     brand and the page content line up on wide screens instead of the
		     header running edge to edge past it. -->
		<header class="border-b bg-background/90 backdrop-blur-xl">
			<div class="container mx-auto flex h-16 w-full items-center px-4 sm:px-6">
				<div class="flex min-w-0 items-center gap-2.5">
					{#if showLogo && logoUrl !== null}
						<img
							bind:this={logoElement}
							src={logoUrl}
							alt=""
							class="h-7 w-auto max-w-40 shrink-0 object-contain"
							referrerpolicy="no-referrer"
							decoding="async"
						/>
					{/if}
					<span class="truncate font-semibold tracking-tight">{brandName}</span>
				</div>
				<div class="ml-auto flex shrink-0 items-center gap-1">
					<ThemeSwitch />
					<LanguageSwitch />
				</div>
			</div>
		</header>
		<main class="container mx-auto w-full px-4 py-6 sm:px-6 sm:py-8 lg:py-10">
			{@render children()}
		</main>
	</div>
	<NavigationProgress />
</Tooltip.Provider>
