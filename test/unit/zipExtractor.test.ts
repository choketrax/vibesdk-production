import { describe, expect, it } from 'vitest';
import { zipSync, strToU8 } from 'fflate';
import { ZipExtractor } from '../../worker/services/sandbox/zipExtractor';

describe('ZipExtractor Comprehensive Archive Security Suite', () => {
	it('1. extracts normal text files successfully', () => {
		const zipData = zipSync({
			'src/index.ts': strToU8('console.log("hello");'),
			'package.json': strToU8('{"name": "test"}'),
		});

		const files = ZipExtractor.extractFiles(zipData.buffer as ArrayBuffer);
		expect(files).toHaveLength(2);
		expect(files.find((f) => f.filePath === 'src/index.ts')?.fileContents).toBe('console.log("hello");');
		expect(files.find((f) => f.filePath === 'package.json')?.fileContents).toBe('{"name": "test"}');
	});

	it('2. path traversal rejection: rejects ".." segments and dot-dot variants', () => {
		expect(() => ZipExtractor.sanitizePath('../evil.sh')).toThrow(/Path traversal attempt detected/);
		expect(() => ZipExtractor.sanitizePath('src/../../etc/passwd')).toThrow(/Path traversal attempt detected/);
		expect(() => ZipExtractor.sanitizePath('foo/bar/../../../secret')).toThrow(/Path traversal attempt detected/);
		expect(() => ZipExtractor.sanitizePath('..\\windows\\system32')).toThrow(/Path traversal attempt detected/);
	});

	it('3. absolute path rejection: rejects Windows drive letters and UNC network paths', () => {
		expect(() => ZipExtractor.sanitizePath('C:/Windows/System32/cmd.exe')).toThrow(/absolute Windows path/);
		expect(() => ZipExtractor.sanitizePath('D:\\Data\\app.ts')).toThrow(/absolute Windows path/);
		expect(() => ZipExtractor.sanitizePath('\\\\server\\share\\evil.exe')).toThrow(/UNC path/);
	});

	it('4. encoded path handling: rejects percent-encoded and double-encoded traversal', () => {
		expect(() => ZipExtractor.sanitizePath('%2e%2e%2fevil.txt')).toThrow(/Path traversal attempt detected/);
		expect(() => ZipExtractor.sanitizePath('%252e%252e%252fevil.txt')).toThrow(/Path traversal attempt detected/);
		expect(() => ZipExtractor.sanitizePath('src/%2e%2e/secret')).toThrow(/Path traversal attempt detected/);
	});

	it('5. path normalization: cleans backslashes, leading slashes, and redundant slashes', () => {
		expect(ZipExtractor.sanitizePath('\\src\\app\\index.ts')).toBe('src/app/index.ts');
		expect(ZipExtractor.sanitizePath('src///components////button.tsx')).toBe('src/components/button.tsx');
		expect(ZipExtractor.sanitizePath('styles/app.css')).toBe('styles/app.css');
	});

	it('6. symbolic link and shortcut rejection: blocks .lnk and .symlink entries', () => {
		expect(() => ZipExtractor.sanitizePath('malicious.lnk')).toThrow(/prohibited extension "\.lnk"/);
		expect(() => ZipExtractor.sanitizePath('nested/link.symlink')).toThrow(/prohibited extension "\.symlink"/);
	});

	it('7. duplicate file path rejection: prevents archive overwrite collisions', () => {
		const dupZip = zipSync({
			'app.ts': strToU8('original content'),
			'APP.TS': strToU8('colliding content'),
		});

		expect(() => ZipExtractor.extractFiles(dupZip.buffer as ArrayBuffer)).toThrow(/Duplicate file path collision/);
	});

	it('8. decompression limits: rejects archive entries exceeding single-file limit', () => {
		const oversizeData = new Uint8Array(ZipExtractor.MAX_SINGLE_FILE_SIZE + 1024);
		const oversizeZip = zipSync({
			'huge.bin': oversizeData,
		});

		expect(() => ZipExtractor.extractFiles(oversizeZip.buffer as ArrayBuffer)).toThrow(/exceeds single file limit/);
	});

	it('9. compressed archive size limit: rejects oversized zip archives upfront', () => {
		// Mock an oversized ArrayBuffer without allocating 26MB of RAM
		const fakeOversizedBuffer = new ArrayBuffer(ZipExtractor.MAX_COMPRESSED_SIZE + 1024);
		expect(() => ZipExtractor.extractFiles(fakeOversizedBuffer)).toThrow(/exceeds 25MB limit/);
	});

	it('10. binary encoding and decoding: correctly encodes binary as base64 and roundtrips', () => {
		const binaryZip = zipSync({
			'image.png': new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		});

		const files = ZipExtractor.extractFiles(binaryZip.buffer as ArrayBuffer);
		expect(files).toHaveLength(1);
		expect(files[0].filePath).toBe('image.png');
		expect(files[0].fileContents.startsWith('base64:')).toBe(true);

		const decoded = ZipExtractor.decodeFileContents(files[0].fileContents);
		expect(decoded[0]).toBe(0x89);
		expect(decoded[1]).toBe(0x50);
	});
});
