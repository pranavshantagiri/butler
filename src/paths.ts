import * as fs from 'fs';
import * as path from 'path';

/** Path rules for the vault and for project folders. No Obsidian imports. */

const TEXT_EXTENSIONS = new Set(['md', 'txt', 'csv', 'canvas', 'base', 'json', 'yaml', 'yml']);
const RESERVED_NAMES = /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i;

export class PathError extends Error {}

export function extensionOf(file: string): string {
	return path.posix.extname(file).slice(1).toLowerCase();
}

export function isTextFile(file: string): boolean {
	return TEXT_EXTENSIONS.has(extensionOf(file));
}

export const isPdf = (file: string): boolean => extensionOf(file) === 'pdf';
export const isImage = (file: string): boolean => ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'avif'].includes(extensionOf(file));

/**
 * Turns what a model typed into a clean path relative to a root folder, or
 * throws. An empty result means the root itself.
 */
export function cleanPath(input: unknown): string {
	if (typeof input !== 'string') throw new PathError('The path must be text.');
	const text = input.trim().normalize('NFC').replace(/\\/g, '/');
	if (text === '' || text === '/' || text === '.' || text === './') return '';
	if (text.startsWith('/') || text.startsWith('~') || /^[a-z]:/i.test(text)) {
		throw new PathError(`"${input}" is an absolute path. Use a path relative to the root, such as Projects/Roadmap.md.`);
	}
	const parts = text.split('/').filter((part) => part !== '' && part !== '.');
	for (const part of parts) {
		if (/^\.\.\s*$/.test(part)) throw new PathError('".." is not allowed in a path.');
		// eslint-disable-next-line no-control-regex -- control characters are what this looks for
		if (/[\u0000-\u001f<>:"|?*]/.test(part)) {
			throw new PathError(`"${part}" contains a character that is not allowed in a file name.`);
		}
		if (/[. ]$/.test(part)) throw new PathError(`"${part}" must not end with a dot or a space.`);
		if (RESERVED_NAMES.test(part)) throw new PathError(`"${part}" is a reserved name.`);
	}
	return parts.join('/');
}

/** A clean vault path outside Obsidian's settings and other hidden folders. */
export function cleanVaultPath(input: unknown, configDir: string): string {
	const clean = cleanPath(input);
	checkNotHidden(clean, configDir);
	return clean;
}

function checkNotHidden(clean: string, configDir: string): void {
	const lower = clean.toLowerCase();
	const config = configDir.toLowerCase();
	if (lower === config || lower.startsWith(`${config}/`) || clean.split('/').some((part) => part.startsWith('.'))) {
		throw new PathError('Hidden files and Obsidian settings are off limits.');
	}
}

/**
 * Follows links on disk and refuses a path that ends up outside the root or in
 * a hidden folder. Parts that do not exist yet are allowed.
 */
export async function checkInsideRoot(root: string, clean: string, configDir?: string): Promise<string> {
	const realRoot = await fs.promises.realpath(root);
	let existing = path.join(realRoot, ...clean.split('/').filter(Boolean));
	const missing: string[] = [];
	for (;;) {
		try {
			existing = await nativeRealpath(existing);
			break;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
			// A link whose target is missing also reports ENOENT.
			if (await isLink(existing)) throw new PathError(`"${clean}" goes through a broken link.`);
			missing.unshift(path.basename(existing));
			existing = path.dirname(existing);
		}
	}
	const nativeRoot = await nativeRealpath(realRoot);
	const full = path.join(existing, ...missing);
	const relative = path.relative(nativeRoot, full);
	if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
		throw new PathError(`"${clean}" is a link that leads outside the allowed folder.`);
	}
	// Short names such as OBSIDI~1 only show their real name here.
	if (configDir !== undefined) checkNotHidden(relative.split(path.sep).join('/'), configDir);
	return full;
}

function nativeRealpath(file: string): Promise<string> {
	return new Promise((resolve, reject) => {
		fs.realpath.native(file, (error, resolved) => (error ? reject(error) : resolve(resolved)));
	});
}

async function isLink(file: string): Promise<boolean> {
	try {
		return (await fs.promises.lstat(file)).isSymbolicLink();
	} catch {
		return false;
	}
}

export const MAX_PROJECT_FILE_BYTES = 200 * 1024;

const SKIPPED_FOLDERS = new Set([
	'node_modules', 'bower_components', 'vendor', 'dist', 'build', 'out', 'target', 'obj', 'coverage',
	'__pycache__', 'venv', 'env', 'site-packages', 'deriveddata', 'pods',
]);

const SECRET_FILES = [
	/^\.env/i,
	/\.(pem|key|p12|pfx|jks|keystore|kdbx|ppk|asc|gpg)$/i,
	/^id_(rsa|dsa|ecdsa|ed25519)/i,
	/^(credentials|secrets?)(\.|$)/i,
	/^service[-_]?account.*\.json$/i,
	/^\.(npmrc|netrc|pypirc|pgpass|htpasswd|git-credentials)$/i,
];

const BINARY_EXTENSIONS = new Set(
	('png jpg jpeg gif webp bmp ico icns tif tiff psd ai svgz pdf zip gz tgz bz2 xz 7z rar jar war exe dll so dylib ' +
		'a o lib bin dat class pyc pyo wasm woff woff2 ttf otf eot mp3 mp4 m4a wav ogg flac mov avi mkv webm ' +
		'sqlite sqlite3 db mdb doc docx xls xlsx ppt pptx odt ods blend fbx glb onnx pt pth safetensors gguf').split(' '),
);

/** Says whether a project path must never be listed or read, whatever its content. */
export function isSkippedInProject(clean: string, isFolder: boolean): boolean {
	const parts = clean.split('/').filter(Boolean);
	const name = parts.pop() ?? '';
	const folders = isFolder ? [...parts, name] : parts;
	if (folders.some((f) => f.startsWith('.') ? f !== '.github' : SKIPPED_FOLDERS.has(f.toLowerCase()))) return true;
	if (isFolder) return false;
	return SECRET_FILES.some((pattern) => pattern.test(name)) || BINARY_EXTENSIONS.has(extensionOf(name));
}

/** Reads a project file as text. Throws if it is too large, secret or not text. */
export async function readProjectText(root: string, input: unknown): Promise<string> {
	const clean = cleanPath(input);
	if (!clean) throw new PathError('Give the path of a file.');
	if (isSkippedInProject(clean, false)) throw new PathError(`"${clean}" is a kind of file that is never read.`);
	const full = await checkInsideRoot(root, clean);
	// A link may point at a skipped file inside the project.
	const real = path.relative(await nativeRealpath(root), full).split(path.sep).join('/');
	if (isSkippedInProject(real, false)) throw new PathError(`"${clean}" is a kind of file that is never read.`);
	let stat: fs.Stats;
	try {
		stat = await fs.promises.stat(full);
	} catch {
		throw new PathError(`"${clean}" does not exist. Use list_project to see the files.`);
	}
	if (!stat.isFile()) throw new PathError(`"${clean}" is a folder. Use list_project to see inside it.`);
	if (stat.size > MAX_PROJECT_FILE_BYTES) throw new PathError(`"${clean}" is larger than 200 KB.`);
	const data = await fs.promises.readFile(full);
	const text = decodeText(data);
	if (text === null) throw new PathError(`"${clean}" is not a text file.`);
	return text;
}

/** Returns null for binary data. */
export function decodeText(data: Buffer): string | null {
	if (data.subarray(0, 8000).includes(0)) return null;
	try {
		return new TextDecoder('utf-8', { fatal: true }).decode(data);
	} catch {
		return null;
	}
}

/** One level of a project folder, without links or skipped files. */
export async function listProjectFolder(root: string, input: unknown): Promise<{ name: string; folder: boolean }[]> {
	const clean = cleanPath(input ?? '');
	if (clean && isSkippedInProject(clean, true)) throw new PathError(`"${clean}" is a folder that is never read.`);
	const full = await checkInsideRoot(root, clean);
	let entries: fs.Dirent[];
	try {
		entries = await fs.promises.readdir(full, { withFileTypes: true });
	} catch {
		throw new PathError(`"${clean}" is not a folder in this project.`);
	}
	return entries
		.filter((e) => (e.isFile() || e.isDirectory()) && !isSkippedInProject(clean ? `${clean}/${e.name}` : e.name, e.isDirectory()))
		.map((e) => ({ name: e.name, folder: e.isDirectory() }))
		.sort((a, b) => Number(b.folder) - Number(a.folder) || a.name.localeCompare(b.name));
}
