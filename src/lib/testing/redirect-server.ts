import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface RedirectServer {
	origin: string;
	/** Requests answered with the redirect, and requests that followed it. */
	counts: { redirected: number; followed: number };
	close(): Promise<void>;
}

/**
 * Loopback server for specs that send a real request: every path answers with
 * `status` and a `location` of `/followed`, which counts whoever goes there.
 */
export async function startRedirectServer(status: number): Promise<RedirectServer> {
	const counts: RedirectServer['counts'] = { redirected: 0, followed: 0 };
	const server: Server = createServer((request, response): void => {
		request.resume();
		if (request.url === '/followed') {
			counts.followed += 1;
			response.end('{}');
			return;
		}
		counts.redirected += 1;
		response.writeHead(status, { location: '/followed' }).end();
	});
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	return {
		origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
		counts,
		close: async (): Promise<void> => {
			await new Promise<void>((resolve) => {
				server.close((): void => resolve());
				server.closeAllConnections();
			});
		}
	};
}
