import * as path from 'path';

export type DiagnosticSeverityLevel = 'error' | 'warning' | 'information';

export interface MetalRelatedInfo {
	filePath: string;
	line: number; // 1-based
	column: number; // 1-based
	message: string;
}

export interface ParsedMetalDiagnostic {
	filePath: string;
	isTargetFile: boolean;
	line: number; // 1-based
	column: number; // 1-based
	severity: DiagnosticSeverityLevel;
	message: string;
	code?: string;
	related: MetalRelatedInfo[];
}

export interface MetalCompilerOptions {
	sdk: string;
	languageVersion: string;
	includePaths: string[];
	extraArgs: string[];
	filePath: string;
	workspaceFolder?: string;
}

export type ToolchainIssueKind =
	| 'missing_xcrun'
	| 'missing_metal_toolchain'
	| 'missing_sdk'
	| 'other';

export interface ToolchainIssue {
	kind: ToolchainIssueKind;
	summary: string;
	detail: string;
	installCommand?: string;
}

export function expandPathVariables(
	input: string,
	filePath: string,
	workspaceFolder?: string
): string {
	const fileDirname = path.dirname(filePath);
	let expanded = input.replace(/\$\{fileDirname\}/g, fileDirname);
	if (workspaceFolder) {
		expanded = expanded.replace(/\$\{workspaceFolder\}/g, workspaceFolder);
	}
	if (!path.isAbsolute(expanded) && workspaceFolder) {
		expanded = path.resolve(workspaceFolder, expanded);
	}
	return expanded;
}

export function buildMetalCompilerArgs(options: MetalCompilerOptions): string[] {
	const args: string[] = [];

	if (options.sdk && options.sdk.trim().length > 0) {
		args.push('-sdk', options.sdk.trim());
	}

	args.push(
		'metal',
		'-x',
		'metal',
		'-fsyntax-only',
		'-fno-color-diagnostics',
		'-fno-caret-diagnostics',
		'-fdiagnostics-show-option'
	);

	const langVersion = options.languageVersion?.trim();
	if (langVersion && langVersion !== 'auto') {
		args.push(`-std=${langVersion}`);
	}

	const seenIncludes = new Set<string>();
	const addInclude = (dir: string | undefined) => {
		if (!dir || dir.trim().length === 0) {
			return;
		}
		const normalized = path.normalize(dir.trim());
		if (!seenIncludes.has(normalized)) {
			seenIncludes.add(normalized);
			args.push('-I', normalized);
		}
	};

	const fileDir = options.filePath ? path.dirname(options.filePath) : undefined;
	addInclude(fileDir);
	addInclude(options.workspaceFolder);

	for (const rawInclude of options.includePaths ?? []) {
		if (rawInclude && rawInclude.trim().length > 0) {
			const expanded = expandPathVariables(
				rawInclude.trim(),
				options.filePath,
				options.workspaceFolder
			);
			addInclude(expanded);
		}
	}

	for (const extra of options.extraArgs ?? []) {
		if (extra && extra.trim().length > 0) {
			args.push(extra.trim());
		}
	}

	// Read live document contents from stdin so unsaved buffers are checked directly.
	args.push('-');

	return args;
}

const DIAGNOSTIC_LINE_RE =
	/^(.+?):(\d+):(\d+):\s+(fatal error|error|warning|note|remark):\s+(.+)$/;
const DIAGNOSTIC_CODE_RE = /\s+\[(-W[^\]]+)\]\s*$/;

function resolveDiagnosticFile(
	rawFile: string,
	targetFilePath: string
): { filePath: string; isTargetFile: boolean } {
	const trimmed = rawFile.trim();
	if (trimmed === '<stdin>' || trimmed === '-') {
		return { filePath: targetFilePath, isTargetFile: true };
	}

	const baseDir = targetFilePath ? path.dirname(targetFilePath) : process.cwd();
	const resolved = path.isAbsolute(trimmed)
		? path.normalize(trimmed)
		: path.resolve(baseDir, trimmed);
	const normalizedTarget = targetFilePath ? path.normalize(targetFilePath) : '';

	return {
		filePath: resolved,
		isTargetFile: normalizedTarget !== '' && resolved === normalizedTarget,
	};
}

export function parseMetalDiagnostics(
	stderr: string,
	targetFilePath: string
): ParsedMetalDiagnostic[] {
	const results: ParsedMetalDiagnostic[] = [];
	const lines = stderr.split(/\r?\n/);

	for (const rawLine of lines) {
		const match = DIAGNOSTIC_LINE_RE.exec(rawLine);
		if (!match) {
			continue;
		}

		const [, rawFile, lineStr, colStr, rawSeverity, rawMsg] = match;
		const line = Math.max(1, parseInt(lineStr, 10));
		const column = Math.max(1, parseInt(colStr, 10));
		const { filePath, isTargetFile } = resolveDiagnosticFile(rawFile, targetFilePath);

		let message = rawMsg.trim();
		let code: string | undefined;
		const codeMatch = DIAGNOSTIC_CODE_RE.exec(message);
		if (codeMatch) {
			code = codeMatch[1];
			message = message.slice(0, codeMatch.index).trim();
		}

		if (rawSeverity === 'note') {
			const parent = results[results.length - 1];
			if (parent) {
				parent.related.push({
					filePath,
					line,
					column,
					message,
				});
			}
			continue;
		}

		let severity: DiagnosticSeverityLevel;
		if (rawSeverity === 'error' || rawSeverity === 'fatal error') {
			severity = 'error';
		} else if (rawSeverity === 'warning') {
			severity = 'warning';
		} else {
			severity = 'information';
		}

		results.push({
			filePath,
			isTargetFile,
			line,
			column,
			severity,
			message,
			code,
			related: [],
		});
	}

	return results;
}

export function classifyToolchainError(
	stderr: string,
	exitCode: number | null,
	spawnErrorCode?: string
): ToolchainIssue | undefined {
	if (spawnErrorCode === 'ENOENT') {
		return {
			kind: 'missing_xcrun',
			summary: 'xcrun not found',
			detail:
				'Could not locate xcrun. Install Xcode or Xcode Command Line Tools to enable Metal compiler diagnostics.',
			installCommand: 'xcode-select --install',
		};
	}

	if (/missing Metal Toolchain|downloadComponent MetalToolchain/i.test(stderr)) {
		return {
			kind: 'missing_metal_toolchain',
			summary: 'Metal Toolchain not installed',
			detail:
				'Xcode requires the Metal Toolchain component to compile .metal shaders. Run `xcodebuild -downloadComponent MetalToolchain` in Terminal.',
			installCommand: 'xcodebuild -downloadComponent MetalToolchain',
		};
	}

	const sdkMatch = stderr.match(/SDK\s+"([^"]+)"\s+cannot be located/i);
	if (sdkMatch) {
		return {
			kind: 'missing_sdk',
			summary: `SDK "${sdkMatch[1]}" not found`,
			detail: `xcrun could not locate the "${sdkMatch[1]}" SDK. Check your "metal.compiler.sdk" setting or Xcode installation.`,
		};
	}

	if (
		/unable to find utility "metal"|no developer tools were found|active developer directory .* does not exist/i.test(
			stderr
		)
	) {
		return {
			kind: 'missing_metal_toolchain',
			summary: 'Metal compiler unavailable',
			detail:
				'xcrun could not find the Metal compiler. Ensure full Xcode (not only Command Line Tools) is installed and selected with xcode-select.',
			installCommand: 'xcodebuild -downloadComponent MetalToolchain',
		};
	}

	// Non-zero exit with diagnostic output is a normal shader compilation failure, not a toolchain error.
	if (exitCode && exitCode !== 0 && DIAGNOSTIC_LINE_RE.test(stderr)) {
		return undefined;
	}

	return undefined;
}
