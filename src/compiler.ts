import { spawn } from 'child_process';
import * as path from 'path';
import {
	MetalCompilerOptions,
	ParsedMetalDiagnostic,
	ToolchainIssue,
	buildMetalCompilerArgs,
	classifyToolchainError,
	parseMetalDiagnostics,
} from './diagnostics';

export interface MetalCompileResult {
	diagnostics: ParsedMetalDiagnostic[];
	toolchainIssue?: ToolchainIssue;
	stderr: string;
	exitCode: number | null;
	cancelled: boolean;
}

export interface RunMetalCompilerParams {
	xcrunPath: string;
	sourceText: string;
	compilerOptions: MetalCompilerOptions;
	signal?: AbortSignal;
	timeoutMs?: number;
}

export function runMetalCompiler(params: RunMetalCompilerParams): Promise<MetalCompileResult> {
	const { xcrunPath, sourceText, compilerOptions, signal, timeoutMs = 15000 } = params;

	return new Promise((resolve) => {
		if (signal?.aborted) {
			resolve({
				diagnostics: [],
				stderr: '',
				exitCode: null,
				cancelled: true,
			});
			return;
		}

		const args = buildMetalCompilerArgs(compilerOptions);
		const cwd = compilerOptions.filePath
			? path.dirname(compilerOptions.filePath)
			: compilerOptions.workspaceFolder || process.cwd();

		let settled = false;
		let cancelled = false;
		let stderr = '';

		const finish = (result: MetalCompileResult) => {
			if (settled) {
				return;
			}
			settled = true;
			clearTimeout(timer);
			if (signal) {
				signal.removeEventListener('abort', onAbort);
			}
			resolve(result);
		};

		const child = spawn(xcrunPath, args, {
			cwd,
			stdio: ['pipe', 'ignore', 'pipe'],
		});

		const killChild = () => {
			try {
				child.kill('SIGTERM');
			} catch {
				// Process may have already exited.
			}
		};

		const onAbort = () => {
			cancelled = true;
			killChild();
			finish({
				diagnostics: [],
				stderr,
				exitCode: null,
				cancelled: true,
			});
		};

		if (signal) {
			signal.addEventListener('abort', onAbort, { once: true });
		}

		const timer = setTimeout(() => {
			killChild();
			finish({
				diagnostics: [],
				toolchainIssue: {
					kind: 'other',
					summary: 'Metal compiler timed out',
					detail: `xcrun metal did not finish within ${timeoutMs}ms.`,
				},
				stderr,
				exitCode: null,
				cancelled: false,
			});
		}, timeoutMs);

		child.stderr?.setEncoding('utf8');
		child.stderr?.on('data', (chunk: string) => {
			stderr += chunk;
		});

		child.on('error', (err: NodeJS.ErrnoException) => {
			const toolchainIssue = classifyToolchainError(stderr, null, err.code) ?? {
				kind: 'other' as const,
				summary: 'Failed to launch xcrun',
				detail: err.message,
			};
			finish({
				diagnostics: [],
				toolchainIssue,
				stderr: stderr || err.message,
				exitCode: null,
				cancelled,
			});
		});

		child.on('close', (exitCode) => {
			if (cancelled) {
				finish({
					diagnostics: [],
					stderr,
					exitCode,
					cancelled: true,
				});
				return;
			}

			const diagnostics = parseMetalDiagnostics(stderr, compilerOptions.filePath);
			const toolchainIssue =
				diagnostics.length === 0
					? classifyToolchainError(stderr, exitCode)
					: undefined;

			finish({
				diagnostics,
				toolchainIssue,
				stderr,
				exitCode,
				cancelled: false,
			});
		});

		if (child.stdin) {
			child.stdin.on('error', () => {
				// Ignore EPIPE if compiler exited early (e.g. missing toolchain).
			});
			child.stdin.end(sourceText, 'utf8');
		}
	});
}

export function checkMetalToolchainVersion(
	xcrunPath: string,
	sdk: string
): Promise<{ ok: boolean; output: string; issue?: ToolchainIssue }> {
	return new Promise((resolve) => {
		const args = sdk ? ['-sdk', sdk, 'metal', '--version'] : ['metal', '--version'];
		let stdout = '';
		let stderr = '';

		const child = spawn(xcrunPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
		child.stdout?.setEncoding('utf8');
		child.stderr?.setEncoding('utf8');
		child.stdout?.on('data', (chunk: string) => {
			stdout += chunk;
		});
		child.stderr?.on('data', (chunk: string) => {
			stderr += chunk;
		});

		child.on('error', (err: NodeJS.ErrnoException) => {
			resolve({
				ok: false,
				output: err.message,
				issue: classifyToolchainError(stderr, null, err.code),
			});
		});

		child.on('close', (code) => {
			const combined = [stdout.trim(), stderr.trim()].filter(Boolean).join('\n');
			if (code === 0) {
				resolve({ ok: true, output: combined });
			} else {
				resolve({
					ok: false,
					output: combined,
					issue: classifyToolchainError(stderr, code),
				});
			}
		});
	});
}
