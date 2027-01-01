import prettier from 'eslint-config-prettier';
import path from 'node:path';
import js from '@eslint/js';
import svelte from 'eslint-plugin-svelte';
import { defineConfig, includeIgnoreFile } from 'eslint/config';
import globals from 'globals';
import ts from 'typescript-eslint';

const gitignorePath = path.resolve(import.meta.dirname, '.gitignore');

export default defineConfig(
	includeIgnoreFile(gitignorePath),
	{ ignores: ['packages/create-signkit/dist/**'] },
	js.configs.recommended,
	ts.configs.recommended,
	svelte.configs.recommended,
	prettier,
	svelte.configs.prettier,
	{
		languageOptions: { globals: { ...globals.browser, ...globals.node } },
		rules: {
			// typescript-eslint strongly recommend that you do not use the no-undef lint rule on TypeScript projects.
			// see: https://typescript-eslint.io/troubleshooting/faqs/eslint/#i-get-errors-from-the-no-undef-rule-about-global-variables-not-being-defined-even-though-there-are-no-typescript-errors
			'no-undef': 'off'
		}
	},
	{
		files: ['**/*.svelte', '**/*.svelte.ts', '**/*.svelte.js'],
		languageOptions: {
			parserOptions: {
				projectService: true,
				extraFileExtensions: ['.svelte'],
				parser: ts.parser
			}
		}
	},
	{
		rules: {
			// Paraglide localizes runtime paths, while the shadcn Button also accepts
			// external URLs. SvelteKit's compile-time resolve() cannot type either case.
			'svelte/no-navigation-without-resolve': 'off'
		}
	},
	{
		// Code that runs on Cloudflare Workers.
		files: ['src/**', 'cloudflare-worker.mjs', 'tools/pdf-seal-authority/{cloudflare,gateway}/**'],
		rules: {
			'no-restricted-syntax': [
				'error',
				{
					selector: "Property[key.name='redirect'] Literal[value='error']",
					message:
						"Cloudflare Workers rejects redirect: 'error' before sending the request. Use 'manual' and handle a 3xx response as a failure."
				}
			]
		}
	}
);
