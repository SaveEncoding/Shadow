/** Private reader protocol: network-order manifest length, UTF-8 manifest, then ordered raw assets. */
import { NativeReadError, type NativeAsset, type NativeConfig, type NativeRequest } from './nativePublicMedia.js';

const TYPE = 'application/vnd.shadow.media.v1';
const MAX_MANIFEST = 8192;
const MAX_MEDIA = 20 * 1024 * 1024;
const MAX_PHOTO = 10 * 1024 * 1024;

class ByteReader {
	private block: Uint8Array = new Uint8Array();
	private offset = 0;
	constructor(private readonly reader: ReadableStreamDefaultReader<Uint8Array>) {}
	async copy(length: number): Promise<Uint8Array> {
		const dst = new Uint8Array(length);
		let pos = 0;
		while (pos < length) {
			if (this.offset === this.block.length) {
				const result = await this.reader.read();
				if (result.done) throw new NativeReadError('content');
				this.block = result.value;
				this.offset = 0;
			}
			const take = Math.min(length - pos, this.block.length - this.offset);
			dst.set(this.block.subarray(this.offset, this.offset + take), pos);
			this.offset += take;
			pos += take;
		}
		return dst;
	}
	async end(): Promise<void> {
		if (this.block.length !== this.offset) throw new NativeReadError('content');
		for (;;) {
			const result = await this.reader.read();
			if (result.done) return;
			if (result.value.length) throw new NativeReadError('content');
		}
	}
}

function dimension(value: unknown): number | undefined {
	return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= 100_000 ? value : undefined;
}

export async function readNativePublicMedia(
	{ endpoint, token, access }: NativeConfig,
	request: NativeRequest,
	fetcher: typeof fetch = fetch,
): Promise<NativeAsset[]> {
	const response = await fetcher(endpoint, {
		method: 'POST',
		headers: {
			authorization: `Bearer ${token}`,
			'content-type': 'application/json',
			accept: TYPE,
			...(access ? { 'CF-Access-Client-Id': access.id, 'CF-Access-Client-Secret': access.secret } : {}),
		},
		body: JSON.stringify(request),
		signal: AbortSignal.timeout(19_000),
		redirect: 'error',
	});
	if (!response.ok) {
		await response.body?.cancel().catch(() => undefined);
		if (response.status === 429) {
			const value = Number(response.headers.get('retry-after'));
			throw new NativeReadError('rate', Number.isSafeInteger(value) && value > 0 ? value : 300);
		}
		// The service uses 451 only for protected content, not for failed authorization.
		if (response.status === 451) throw new NativeReadError('protected');
		if (response.status === 401 || response.status === 424) throw new NativeReadError('setup');
		if (response.status === 413) throw new NativeReadError('limit');
		if (response.status === 409) throw new NativeReadError('content');
		if (response.status === 403 || response.status === 404) throw new NativeReadError('source');
		throw new NativeReadError('retry');
	}
	if (response.headers.get('content-type')?.split(';')[0] !== TYPE || !response.body) {
		await response.body?.cancel().catch(() => undefined);
		throw new NativeReadError('content');
	}
	const stream = response.body.getReader();
	const reader = new ByteReader(stream);
	try {
		const prefix = await reader.copy(4);
		const length = new DataView(prefix.buffer, prefix.byteOffset, prefix.byteLength).getUint32(0);
		if (length < 2 || length > MAX_MANIFEST) throw new NativeReadError('content');
		const manifest = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await reader.copy(length))) as {
			username?: unknown;
			ids?: unknown;
			assets?: unknown;
		};
		const wantedMedia = request.items.filter(({ kind }) => kind !== 'text');
		if (
			manifest?.username !== request.username ||
			!Array.isArray(manifest.ids) ||
			manifest.ids.length !== request.items.length ||
			manifest.ids.some((id, i) => id !== request.items[i]!.id) ||
			!Array.isArray(manifest.assets) ||
			manifest.assets.length !== wantedMedia.length
		)
			throw new NativeReadError('content');
		let total = 0;
		const entries = manifest.assets.map((entry: unknown, i) => {
			if (typeof entry !== 'object' || entry === null) throw new NativeReadError('content');
			const asset = entry as { id?: unknown; length?: unknown; extension?: unknown; width?: unknown; height?: unknown };
			const wanted = wantedMedia[i]!;
			const ext = asset.extension;
			if (
				asset.id !== wanted.id ||
				typeof ext !== 'string' ||
				!(wanted.kind === 'video' ? ext === 'mp4' : /^(jpg|png|webp)$/.test(ext)) ||
				typeof asset.length !== 'number' ||
				!Number.isSafeInteger(asset.length) ||
				asset.length <= 0
			)
				throw new NativeReadError('content');
			total += asset.length;
			if (total > MAX_MEDIA || (wanted.kind === 'photo' && asset.length > MAX_PHOTO)) throw new NativeReadError('limit');
			return { length: asset.length, extension: ext, width: dimension(asset.width), height: dimension(asset.height) };
		});
		const result: NativeAsset[] = [];
		for (const { length: size, ...entry } of entries) result.push({ ...entry, bytes: await reader.copy(size) });
		await reader.end();
		return result;
	} catch (error) {
		if (error instanceof SyntaxError || error instanceof TypeError) throw new NativeReadError('content');
		throw error;
	} finally {
		await stream.cancel().catch(() => undefined);
	}
}
