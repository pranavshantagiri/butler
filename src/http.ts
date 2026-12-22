import * as http from 'http';
import * as https from 'https';
import * as tls from 'tls';
import { ServerOfflineError } from './types';

function parseUrl(input: string): URL {
	let url: URL;
	try {
		url = new URL(input.trim());
	} catch {
		throw new Error('Enter a full address, such as http://127.0.0.1:11434.');
	}
	if (url.username || url.password || url.search || url.hash) {
		throw new Error('The address must not contain a login, a query or a fragment.');
	}
	return url;
}

/** True if the address points at this computer. */
export function isLocalUrl(input: string): boolean {
	const host = parseUrl(input).hostname.toLowerCase();
	return host === 'localhost' || host === '[::1]' || /^127\.\d+\.\d+\.\d+$/.test(host);
}

/** Returns the address without a trailing slash, or throws if it is not on this computer. */
export function checkLocalUrl(input: string): string {
	const url = parseUrl(input);
	if (url.protocol !== 'http:') throw new Error('The address must start with http://.');
	if (!isLocalUrl(input)) {
		throw new Error('Only addresses on this computer are allowed here (127.0.0.1 or localhost).');
	}
	return url.origin + url.pathname.replace(/\/+$/, '');
}

/** Like checkLocalUrl, but also allows other computers if the connection is encrypted. */
export function checkServerUrl(input: string): string {
	const url = parseUrl(input);
	if (url.protocol === 'https:') return url.origin + url.pathname.replace(/\/+$/, '');
	if (!isLocalUrl(input)) throw new Error('Servers on other computers must use https://.');
	return checkLocalUrl(input);
}

export class HttpError extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message);
	}
}

export function abortError(): Error {
	const error = new Error('Stopped');
	error.name = 'AbortError';
	return error;
}

let trusted: string[] | undefined;

/**
 * Node only knows its own list of certificate authorities. Company networks
 * and some virus scanners add one to the system, so trust those as well, as
 * browsers do. Older versions of Obsidian cannot read the system's list.
 */
function trustedCertificates(): string[] | undefined {
	if (trusted || typeof tls.getCACertificates !== 'function') return trusted;
	trusted = [...new Set([...tls.getCACertificates('default'), ...tls.getCACertificates('system')])];
	return trusted;
}

interface RequestOptions {
	body?: object;
	headers?: Record<string, string>;
	signal?: AbortSignal;
	timeoutMs?: number;
	/** Called for each complete line as it arrives. */
	onLine: (line: string) => void;
}

/**
 * Sends a request and hands the reply over line by line. Redirects are not
 * followed, so keys and notes only ever go to the address in the settings.
 */
export function requestLines(url: string, options: RequestOptions): Promise<void> {
	const { body, headers, signal, timeoutMs, onLine } = options;
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(abortError());
			return;
		}
		const payload = body === undefined ? undefined : JSON.stringify(body);
		let settled = false;
		const finish = (error?: Error) => {
			if (settled) return;
			settled = true;
			signal?.removeEventListener('abort', onAbort);
			if (error) {
				req.destroy();
				reject(error);
			} else {
				resolve();
			}
		};
		const onAbort = () => finish(abortError());

		const secure = url.startsWith('https:');
		const req = (secure ? https : http).request(
			url,
			{
				...(secure ? { ca: trustedCertificates() } : {}),
				method: payload === undefined ? 'GET' : 'POST',
				headers: {
					...headers,
					...(payload === undefined
						? {}
						: {
								'Content-Type': 'application/json',
								'Content-Length': Buffer.byteLength(payload),
							}),
				},
			},
			(res) => {
				const status = res.statusCode ?? 0;
				const ok = status >= 200 && status < 300;
				let pending = '';
				res.setEncoding('utf8');
				res.on('data', (chunk: string) => {
					if (settled) return;
					pending += chunk;
					if (!ok) return;
					const lines = pending.split('\n');
					pending = lines.pop() ?? '';
					try {
						for (const line of lines) if (line.trim()) onLine(line.trim());
					} catch (error) {
						finish(error instanceof Error ? error : new Error(String(error)));
					}
				});
				res.on('error', () => finish(new Error('The connection to the model server was lost.')));
				res.on('aborted', () => finish(new Error('The connection to the model server was lost.')));
				res.on('end', () => {
					if (!ok) {
						finish(new HttpError(status, readErrorBody(pending) || `The server answered with status ${status}.`));
						return;
					}
					try {
						if (!settled && pending.trim()) onLine(pending.trim());
						finish();
					} catch (error) {
						finish(error instanceof Error ? error : new Error(String(error)));
					}
				});
			},
		);
		signal?.addEventListener('abort', onAbort, { once: true });
		if (timeoutMs) {
			req.setTimeout(timeoutMs, () => finish(new ServerOfflineError(`No answer from ${url}.`)));
		}
		req.on('error', (error: NodeJS.ErrnoException) => {
			const offline = ['ECONNREFUSED', 'ENOTFOUND', 'EHOSTUNREACH', 'ETIMEDOUT', 'EAI_AGAIN'].includes(error.code ?? '');
			finish(offline ? new ServerOfflineError(`Cannot reach ${url}.`) : error);
		});
		req.end(payload);
	});
}

/** Fetches a whole JSON reply. */
export async function requestJson(
	url: string,
	options: Omit<RequestOptions, 'onLine'> = {},
): Promise<unknown> {
	const lines: string[] = [];
	await requestLines(url, { ...options, onLine: (line) => lines.push(line) });
	return JSON.parse(lines.join('\n'));
}

/** Servers wrap errors as {"error": "text"} or {"error": {"message": "text"}}. */
export function errorFromPayload(value: unknown): string | null {
	const error = (value as { error?: unknown } | null)?.error;
	if (typeof error === 'string') return error;
	const message = (error as { message?: unknown } | null | undefined)?.message;
	return typeof message === 'string' ? message : null;
}

function readErrorBody(text: string): string {
	try {
		return errorFromPayload(JSON.parse(text)) ?? text.slice(0, 300);
	} catch {
		return text.slice(0, 300);
	}
}
