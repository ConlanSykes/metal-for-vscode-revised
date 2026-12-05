import * as path from 'path';
import * as vscode from 'vscode';
import { checkMetalToolchainVersion, runMetalCompiler } from './compiler';
import {
	DiagnosticSeverityLevel,
	ParsedMetalDiagnostic,
	ToolchainIssue,
} from './diagnostics';

interface ExtensionSettings {
	enable: boolean;
	run: 'onType' | 'onSave';
	debounceMs: number;
	sdk: string;
	languageVersion: string;
	includePaths: string[];
	extraArgs: string[];
	xcrunPath: string;
}

function getSettings(resource?: vscode.Uri): ExtensionSettings {
	const cfg = vscode.workspace.getConfiguration('metal', resource);
	return {
		enable: cfg.get<boolean>('diagnostics.enable', true),
		run: cfg.get<'onType' | 'onSave'>('diagnostics.run', 'onType'),
		debounceMs: Math.min(5000, Math.max(100, cfg.get<number>('diagnostics.debounceMs', 400))),
		sdk: cfg.get<string>('compiler.sdk', 'macosx'),
		languageVersion: cfg.get<string>('compiler.languageVersion', 'auto'),
		includePaths: cfg.get<string[]>('compiler.includePaths', []),
		extraArgs: cfg.get<string[]>('compiler.extraArgs', []),
		xcrunPath: cfg.get<string>('compiler.xcrunPath', '/usr/bin/xcrun'),
	};
}

function isMetalDocument(doc: vscode.TextDocument): boolean {
	return doc.languageId === 'metal' && (doc.uri.scheme === 'file' || doc.uri.scheme === 'untitled');
}

function toVscodeSeverity(level: DiagnosticSeverityLevel): vscode.DiagnosticSeverity {
	switch (level) {
		case 'error':
			return vscode.DiagnosticSeverity.Error;
		case 'warning':
			return vscode.DiagnosticSeverity.Warning;
		default:
			return vscode.DiagnosticSeverity.Information;
	}
}

function buildDiagnosticRange(doc: vscode.TextDocument, line1: number, col1: number): vscode.Range {
	const lineIdx = Math.min(Math.max(0, line1 - 1), Math.max(0, doc.lineCount - 1));
	const lineText = doc.lineAt(lineIdx).text;
	const startChar = Math.min(Math.max(0, col1 - 1), lineText.length);

	// Highlight the full identifier/token at the diagnostic column when possible.
	const tail = lineText.slice(startChar);
	const tokenMatch = /^[A-Za-z_][A-Za-z0-9_]*|^0[xXbB][0-9a-fA-F']+|^[^\s;,()[\]{}]+/.exec(tail);
	const endChar = tokenMatch
		? Math.min(lineText.length, startChar + Math.max(1, tokenMatch[0].length))
		: Math.min(lineText.length, startChar + 1);

	return new vscode.Range(lineIdx, startChar, lineIdx, endChar);
}

function toVscodeDiagnostics(
	doc: vscode.TextDocument,
	parsed: ParsedMetalDiagnostic[]
): vscode.Diagnostic[] {
	return parsed.map((item) => {
		let range: vscode.Range;
		let message = item.message;

		if (item.isTargetFile) {
			range = buildDiagnosticRange(doc, item.line, item.column);
		} else {
			// Surface errors from included headers at line 1 with file/line context + clickable related info.
			range = new vscode.Range(0, 0, 0, Math.min(1, doc.lineAt(0).text.length));
			message = `In ${path.basename(item.filePath)}:${item.line}:${item.column}: ${item.message}`;
		}

		const diag = new vscode.Diagnostic(range, message, toVscodeSeverity(item.severity));
		diag.source = 'metal';
		if (item.code) {
			diag.code = item.code;
		}

		const related: vscode.DiagnosticRelatedInformation[] = [];
		if (!item.isTargetFile) {
			const headerLine = Math.max(0, item.line - 1);
			const headerCol = Math.max(0, item.column - 1);
			related.push(
				new vscode.DiagnosticRelatedInformation(
					new vscode.Location(
						vscode.Uri.file(item.filePath),
						new vscode.Position(headerLine, headerCol)
					),
					item.message
				)
			);
		}

		for (const note of item.related) {
			const noteLine = Math.max(0, note.line - 1);
			const noteCol = Math.max(0, note.column - 1);
			const noteUri =
				note.filePath === doc.uri.fsPath
					? doc.uri
					: vscode.Uri.file(note.filePath);
			related.push(
				new vscode.DiagnosticRelatedInformation(
					new vscode.Location(noteUri, new vscode.Position(noteLine, noteCol)),
					note.message
				)
			);
		}

		if (related.length > 0) {
			diag.relatedInformation = related;
		}

		return diag;
	});
}

export function activate(context: vscode.ExtensionContext): void {
	const diagnosticCollection = vscode.languages.createDiagnosticCollection('metal');
	const outputChannel = vscode.window.createOutputChannel('Metal Shader');
	const statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
	statusBar.command = 'metal.checkShader';

	const pendingTimers = new Map<string, NodeJS.Timeout>();
	const inFlightControllers = new Map<string, AbortController>();
	let toolchainWarned = false;
	let lastToolchainIssue: ToolchainIssue | undefined;

	const updateStatusBar = (editor?: vscode.TextEditor) => {
		const activeEditor = editor ?? vscode.window.activeTextEditor;
		if (!activeEditor || !isMetalDocument(activeEditor.document)) {
			statusBar.hide();
			return;
		}

		const settings = getSettings(activeEditor.document.uri);
		if (process.platform !== 'darwin') {
			statusBar.text = '$(code) Metal';
			statusBar.tooltip = 'Metal syntax highlighting active (xcrun metal diagnostics require macOS)';
			statusBar.show();
			return;
		}

		if (!settings.enable) {
			statusBar.text = '$(circle-slash) Metal';
			statusBar.tooltip = 'Metal compiler diagnostics are disabled (metal.diagnostics.enable)';
			statusBar.show();
			return;
		}

		if (lastToolchainIssue) {
			statusBar.text = `$(warning) Metal: ${lastToolchainIssue.summary}`;
			statusBar.tooltip = `${lastToolchainIssue.detail}\nClick to re-check.`;
			statusBar.show();
			return;
		}

		const diags = diagnosticCollection.get(activeEditor.document.uri) ?? [];
		const errors = diags.filter((d) => d.severity === vscode.DiagnosticSeverity.Error).length;
		const warnings = diags.filter((d) => d.severity === vscode.DiagnosticSeverity.Warning).length;
		const versionTag =
			settings.languageVersion === 'auto' ? settings.sdk : settings.languageVersion;

		if (errors > 0) {
			statusBar.text = `$(error) Metal (${errors} error${errors === 1 ? '' : 's'})`;
		} else if (warnings > 0) {
			statusBar.text = `$(warning) Metal (${warnings} warning${warnings === 1 ? '' : 's'})`;
		} else {
			statusBar.text = `$(check) Metal (${versionTag})`;
		}
		statusBar.tooltip = `Metal compiler diagnostics (${settings.sdk}, -std=${settings.languageVersion}). Click to re-check.`;
		statusBar.show();
	};

	const notifyToolchainIssue = async (issue: ToolchainIssue) => {
		if (toolchainWarned) {
			return;
		}
		toolchainWarned = true;

		const actions: string[] = [];
		if (issue.installCommand) {
			actions.push('Copy Install Command');
		}
		actions.push('Open Settings', 'Disable Diagnostics');

		const choice = await vscode.window.showWarningMessage(
			`Metal for VS Code Revised: ${issue.detail}`,
			...actions
		);

		if (choice === 'Copy Install Command' && issue.installCommand) {
			await vscode.env.clipboard.writeText(issue.installCommand);
			vscode.window.showInformationMessage(`Copied to clipboard: ${issue.installCommand}`);
		} else if (choice === 'Open Settings') {
			await vscode.commands.executeCommand('workbench.action.openSettings', 'metal.compiler');
		} else if (choice === 'Disable Diagnostics') {
			await vscode.workspace
				.getConfiguration('metal')
				.update('diagnostics.enable', false, vscode.ConfigurationTarget.Global);
		}
	};

	const cancelDocumentWork = (uriKey: string) => {
		const timer = pendingTimers.get(uriKey);
		if (timer) {
			clearTimeout(timer);
			pendingTimers.delete(uriKey);
		}
		const controller = inFlightControllers.get(uriKey);
		if (controller) {
			controller.abort();
			inFlightControllers.delete(uriKey);
		}
	};

	const checkDocument = async (doc: vscode.TextDocument) => {
		if (!isMetalDocument(doc)) {
			return;
		}

		const uriKey = doc.uri.toString();
		cancelDocumentWork(uriKey);

		if (process.platform !== 'darwin') {
			updateStatusBar();
			return;
		}

		const settings = getSettings(doc.uri);
		if (!settings.enable) {
			diagnosticCollection.delete(doc.uri);
			updateStatusBar();
			return;
		}

		const controller = new AbortController();
		inFlightControllers.set(uriKey, controller);

		const workspaceFolder = vscode.workspace.getWorkspaceFolder(doc.uri)?.uri.fsPath;
		const filePath = doc.uri.scheme === 'file' ? doc.uri.fsPath : '';

		const result = await runMetalCompiler({
			xcrunPath: settings.xcrunPath,
			sourceText: doc.getText(),
			compilerOptions: {
				sdk: settings.sdk,
				languageVersion: settings.languageVersion,
				includePaths: settings.includePaths,
				extraArgs: settings.extraArgs,
				filePath,
				workspaceFolder,
			},
			signal: controller.signal,
		});

		if (inFlightControllers.get(uriKey) === controller) {
			inFlightControllers.delete(uriKey);
		}

		if (result.cancelled) {
			return;
		}

		if (result.toolchainIssue) {
			lastToolchainIssue = result.toolchainIssue;
			outputChannel.appendLine(`[toolchain] ${result.toolchainIssue.summary}: ${result.stderr.trim()}`);
			diagnosticCollection.delete(doc.uri);
			updateStatusBar();
			void notifyToolchainIssue(result.toolchainIssue);
			return;
		}

		lastToolchainIssue = undefined;
		const vscodeDiagnostics = toVscodeDiagnostics(doc, result.diagnostics);
		diagnosticCollection.set(doc.uri, vscodeDiagnostics);
		updateStatusBar();
	};

	const scheduleCheck = (doc: vscode.TextDocument) => {
		if (!isMetalDocument(doc) || process.platform !== 'darwin') {
			return;
		}
		const settings = getSettings(doc.uri);
		if (!settings.enable || settings.run !== 'onType') {
			return;
		}
		const uriKey = doc.uri.toString();
		const existing = pendingTimers.get(uriKey);
		if (existing) {
			clearTimeout(existing);
		}
		const timer = setTimeout(() => {
			pendingTimers.delete(uriKey);
			void checkDocument(doc);
		}, settings.debounceMs);
		pendingTimers.set(uriKey, timer);
	};

	context.subscriptions.push(
		diagnosticCollection,
		outputChannel,
		statusBar,
		{
			dispose: () => {
				for (const key of new Set([...pendingTimers.keys(), ...inFlightControllers.keys()])) {
					cancelDocumentWork(key);
				}
			},
		},
		vscode.window.onDidChangeActiveTextEditor((editor) => updateStatusBar(editor)),
		vscode.workspace.onDidOpenTextDocument((doc) => {
			if (isMetalDocument(doc)) {
				void checkDocument(doc);
			}
		}),
		vscode.workspace.onDidSaveTextDocument((doc) => {
			if (isMetalDocument(doc)) {
				void checkDocument(doc);
			}
		}),
		vscode.workspace.onDidChangeTextDocument((event) => {
			if (isMetalDocument(event.document)) {
				scheduleCheck(event.document);
			}
		}),
		vscode.workspace.onDidCloseTextDocument((doc) => {
			const uriKey = doc.uri.toString();
			cancelDocumentWork(uriKey);
			diagnosticCollection.delete(doc.uri);
		}),
		vscode.workspace.onDidChangeConfiguration((event) => {
			if (event.affectsConfiguration('metal')) {
				toolchainWarned = false;
				lastToolchainIssue = undefined;
				for (const doc of vscode.workspace.textDocuments) {
					if (isMetalDocument(doc)) {
						void checkDocument(doc);
					}
				}
				updateStatusBar();
			}
		}),
		vscode.commands.registerCommand('metal.checkShader', async () => {
			const editor = vscode.window.activeTextEditor;
			if (!editor || !isMetalDocument(editor.document)) {
				vscode.window.showInformationMessage('Open a Metal (.metal or .msl) file to check.');
				return;
			}
			toolchainWarned = false;
			lastToolchainIssue = undefined;
			await checkDocument(editor.document);
		}),
		vscode.commands.registerCommand('metal.checkToolchain', async () => {
			if (process.platform !== 'darwin') {
				vscode.window.showInformationMessage(
					'Apple Metal compiler diagnostics (xcrun metal) are only available on macOS. Syntax highlighting remains active on all platforms.'
				);
				return;
			}
			const settings = getSettings(vscode.window.activeTextEditor?.document.uri);
			const res = await checkMetalToolchainVersion(settings.xcrunPath, settings.sdk);
			outputChannel.appendLine(`[checkToolchain] sdk=${settings.sdk}`);
			outputChannel.appendLine(res.output || '(no output)');
			outputChannel.show(true);
			if (res.ok) {
				lastToolchainIssue = undefined;
				vscode.window.showInformationMessage(`Metal toolchain ready (${settings.sdk}).`);
			} else if (res.issue) {
				lastToolchainIssue = res.issue;
				toolchainWarned = false;
				void notifyToolchainIssue(res.issue);
			} else {
				vscode.window.showErrorMessage(`Metal toolchain check failed: ${res.output}`);
			}
			updateStatusBar();
		})
	);

	// Check any Metal files already open at activation time.
	for (const doc of vscode.workspace.textDocuments) {
		if (isMetalDocument(doc)) {
			void checkDocument(doc);
		}
	}
	updateStatusBar();
}

export function deactivate(): void {
	// Resources are disposed via context.subscriptions.
}
