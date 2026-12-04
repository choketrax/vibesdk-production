import { unzipSync } from 'fflate';
import type { TemplateFile } from './sandboxTypes';

/**
 * In-memory zip extraction service for Cloudflare Workers
 * Extracts and encodes file contents as UTF-8 strings or base64 for binary data.
 * Enforces strict archive security limits against zip bombs, path traversal,
 * memory exhaustion, duplicate collisions, and symlink attacks.
 */
export class ZipExtractor {
    // Max compressed archive size (25MB)
    public static readonly MAX_COMPRESSED_SIZE = 25 * 1024 * 1024;

    // Max uncompressed cumulative size (50MB)
    public static readonly MAX_UNCOMPRESSED_SIZE = 50 * 1024 * 1024;

    // Max single uncompressed file size (10MB)
    public static readonly MAX_SINGLE_FILE_SIZE = 10 * 1024 * 1024;

    // Max total files extracted
    public static readonly MAX_FILE_COUNT = 500;

    // Known binary file extensions - skip UTF-8 decode attempt
    private static readonly BINARY_EXTENSIONS = new Set([
        '.png', '.jpg', '.jpeg', '.gif', '.ico', '.webp', '.bmp',
        '.woff', '.woff2', '.ttf', '.otf', '.eot',
        '.zip', '.tar', '.gz', '.pdf',
        '.mp3', '.mp4', '.webm', '.ogg',
        '.bin', '.exe', '.dll', '.so'
    ]);

    // Known dangerous or symlink file extensions
    private static readonly DISALLOWED_EXTENSIONS = new Set([
        '.lnk', '.symlink', '.url'
    ]);

    // TextDecoder
    private static readonly utf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });

    /**
     * Sanitizes and validates that an archive entry path is safe.
     * Rejects:
     * - Null bytes
     * - Path traversal (e.g. "..")
     * - URL-encoded or double-encoded path traversal (e.g. "%2e%2e", "%252e%252e")
     * - Absolute Unix paths (e.g. "/etc/passwd")
     * - Windows absolute paths with drive letters (e.g. "C:\...")
     * - Symlink or shortcut files (.lnk, .symlink)
     */
    static sanitizePath(rawPath: string): string {
        if (!rawPath || typeof rawPath !== 'string') {
            throw new Error('Invalid file path: path must be a non-empty string');
        }
        if (rawPath.includes('\0')) {
            throw new Error('Path traversal attempt detected: null byte in path');
        }

        // Iterative URL percent-decoding (up to 2 levels) to prevent %2e%2e evasion
        let decoded = rawPath;
        for (let i = 0; i < 2; i++) {
            if (decoded.includes('%')) {
                try {
                    const next = decodeURIComponent(decoded);
                    if (next === decoded) break;
                    decoded = next;
                } catch {
                    break;
                }
            }
        }

        if (decoded.includes('\0')) {
            throw new Error('Path traversal attempt detected: null byte in encoded path');
        }

        // Reject Windows drive letters
        if (/^[a-zA-Z]:/.test(decoded) || /^[a-zA-Z]:/.test(rawPath)) {
            throw new Error(`Path traversal attempt detected: absolute Windows path "${rawPath}"`);
        }

        // Reject UNC paths (e.g. \\server\share)
        if (rawPath.startsWith('\\\\') || decoded.startsWith('\\\\')) {
            throw new Error(`Path traversal attempt detected: UNC path "${rawPath}"`);
        }

        // Normalize backslashes to forward slashes, strip leading slashes, collapse redundant slashes
        const normalized = decoded
            .replace(/\\/g, '/')
            .replace(/\/+/g, '/')
            .replace(/^\/+/, '');

        const segments = normalized.split('/');
        for (const segment of segments) {
            if (segment === '..') {
                throw new Error(`Path traversal attempt detected: "${rawPath}" contains illegal ".." segment`);
            }
        }

        // Check disallowed extensions (symlinks / shortcuts)
        const lastDot = normalized.lastIndexOf('.');
        if (lastDot !== -1) {
            const ext = normalized.substring(lastDot).toLowerCase();
            if (this.DISALLOWED_EXTENSIONS.has(ext)) {
                throw new Error(`Disallowed archive entry type: "${rawPath}" matches prohibited extension "${ext}"`);
            }
        }

        return normalized;
    }

    /**
     * Extracts all files from a zip archive with multi-layer security validation.
     * 
     * @param zipBuffer - ArrayBuffer containing the zip file
     * @returns Array of extracted files with sanitized paths and encoded contents
     * @throws Error if zip exceeds compressed/uncompressed limits or violates security checks
     */
    static extractFiles(zipBuffer: ArrayBuffer): TemplateFile[] {
        if (!zipBuffer || !(zipBuffer instanceof ArrayBuffer)) {
            throw new Error('Invalid zip buffer provided');
        }

        if (zipBuffer.byteLength > this.MAX_COMPRESSED_SIZE) {
            throw new Error(
                `Compressed archive size (${(zipBuffer.byteLength / 1024 / 1024).toFixed(1)}MB) exceeds ${this.MAX_COMPRESSED_SIZE / 1024 / 1024}MB limit`
            );
        }

        try {
            const uint8Array = new Uint8Array(zipBuffer);
            const unzipped = unzipSync(uint8Array);
            
            const files: TemplateFile[] = [];
            const seenPaths = new Set<string>();
            let totalUncompressedSize = 0;
            
            for (const [rawFilePath, fileData] of Object.entries(unzipped)) {
                // Skip directory entries
                if (rawFilePath.endsWith('/') || rawFilePath.endsWith('\\')) {
                    continue;
                }

                // Check file count limit
                if (files.length >= this.MAX_FILE_COUNT) {
                    throw new Error(`Archive exceeds maximum file count limit of ${this.MAX_FILE_COUNT} files`);
                }

                // Check single file decompression size limit
                if (fileData.byteLength > this.MAX_SINGLE_FILE_SIZE) {
                    throw new Error(
                        `Entry "${rawFilePath}" size (${(fileData.byteLength / 1024 / 1024).toFixed(1)}MB) exceeds single file limit of ${this.MAX_SINGLE_FILE_SIZE / 1024 / 1024}MB`
                    );
                }
                
                // Enforce path traversal, encoded path, and absolute path protection
                const filePath = this.sanitizePath(rawFilePath);

                // Enforce duplicate path rejection (prevent overwrite collision attacks)
                const lowerKey = filePath.toLowerCase();
                if (seenPaths.has(lowerKey)) {
                    throw new Error(`Duplicate file path collision detected in archive: "${filePath}"`);
                }
                seenPaths.add(lowerKey);
                
                // Check cumulative size limit
                totalUncompressedSize += fileData.byteLength;
                if (totalUncompressedSize > this.MAX_UNCOMPRESSED_SIZE) {
                    throw new Error(
                        `Total uncompressed size exceeds ${this.MAX_UNCOMPRESSED_SIZE / 1024 / 1024}MB limit`
                    );
                }
                
                let fileContents: string;
                const isBinary = this.isBinaryExtension(filePath);
                
                if (isBinary) {
                    fileContents = `base64:${this.base64Encode(fileData)}`;
                } else {
                    try {
                        fileContents = this.utf8Decoder.decode(fileData);
                    } catch {
                        fileContents = `base64:${this.base64Encode(fileData)}`;
                    }
                }
                
                files.push({
                    filePath,
                    fileContents
                });
            }
            
            return files;
        } catch (error) {
            if (error instanceof Error) {
                throw new Error(`Failed to extract zip: ${error.message}`);
            }
            throw new Error('Failed to extract zip: Unknown error');
        }
    }

    /**
     * Decodes file contents to bytes
     */
    static decodeFileContents(fileContents: string): Uint8Array {
        if (fileContents.startsWith('base64:')) {
            const base64Data = fileContents.substring(7);
            const binaryString = atob(base64Data);
            const bytes = new Uint8Array(binaryString.length);
            for (let i = 0; i < binaryString.length; i++) {
                bytes[i] = binaryString.charCodeAt(i);
            }
            return bytes;
        }
        
        const encoder = new TextEncoder();
        return encoder.encode(fileContents);
    }

    static isBinaryContent(fileContents: string): boolean {
        return fileContents.startsWith('base64:');
    }

    private static isBinaryExtension(filePath: string): boolean {
        const lastDot = filePath.lastIndexOf('.');
        if (lastDot === -1) return false;
        
        const ext = filePath.substring(lastDot).toLowerCase();
        return this.BINARY_EXTENSIONS.has(ext);
    }

    private static base64Encode(data: Uint8Array): string {
        let binaryString = '';
        const len = data.length;
        const chunkSize = 8192;
        for (let i = 0; i < len; i += chunkSize) {
            const chunk = data.subarray(i, Math.min(i + chunkSize, len));
            binaryString += String.fromCharCode(...chunk);
        }
        return btoa(binaryString);
    }
}
