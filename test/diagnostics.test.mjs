import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
	buildMetalCompilerArgs,
	classifyToolchainError,
	expandPathVariables,
	parseMetalDiagnostics,
} = require('../out/diagnostics.js');
const { runMetalCompiler } = require('../out/compiler.js');

test('expandPathVariables resolves ${fileDirname}, ${workspaceFolder}, and relative paths', () => {
	const file = '/Users/dev/My Project/Shaders/main.metal';
	const ws = '/Users/dev/My Project';

	assert.equal(expandPathVariables('${fileDirname}/inc', file, ws), '/Users/dev/My Project/Shaders/inc');
	assert.equal(expandPathVariables('${workspaceFolder}/Common', file, ws), '/Users/dev/My Project/Common');
	assert.equal(expandPathVariables('Shared/Headers', file, ws), '/Users/dev/My Project/Shared/Headers');
	assert.equal(expandPathVariables('/opt/metal/include', file, ws), '/opt/metal/include');
});

test('buildMetalCompilerArgs configures SDK, language standard, deduplicated includes, extraArgs, and stdin', () => {
	const argsAuto = buildMetalCompilerArgs({
		sdk: 'macosx',
		languageVersion: 'auto',
		includePaths: ['${fileDirname}', '${workspaceFolder}/Common', 'RelativeInc'],
		extraArgs: ['-Wall', '-DMY_MACRO=1'],
		filePath: '/Users/dev/App/Shaders/test.metal',
		workspaceFolder: '/Users/dev/App',
	});

	assert.equal(argsAuto[0], '-sdk');
	assert.equal(argsAuto[1], 'macosx');
	assert.ok(argsAuto.includes('metal'));
	assert.ok(argsAuto.includes('-fsyntax-only'));
	assert.ok(argsAuto.includes('-fno-color-diagnostics'));
	assert.ok(!argsAuto.some((a) => a.startsWith('-std=')));
	assert.ok(argsAuto.includes('-Wall'));
	assert.ok(argsAuto.includes('-DMY_MACRO=1'));
	assert.equal(argsAuto.at(-1), '-');

	// Verify fileDir is included once (deduplicated against ${fileDirname})
	const includeDirs = [];
	for (let i = 0; i < argsAuto.length; i++) {
		if (argsAuto[i] === '-I') {
			includeDirs.push(argsAuto[i + 1]);
		}
	}
	assert.deepEqual(includeDirs, [
		'/Users/dev/App/Shaders',
		'/Users/dev/App',
		'/Users/dev/App/Common',
		'/Users/dev/App/RelativeInc',
	]);

	const args41 = buildMetalCompilerArgs({
		sdk: 'iphoneos',
		languageVersion: 'metal4.1',
		includePaths: [],
		extraArgs: [],
		filePath: '/tmp/a.metal',
	});
	assert.ok(args41.includes('-std=metal4.1'));
	assert.equal(args41[1], 'iphoneos');
});

test('parseMetalDiagnostics parses errors, warnings with codes, notes, and included header diagnostics', () => {
	const targetFile = '/Users/dev/My Project/Shaders/main.metal';
	const stderr = [
		'In file included from <stdin>:2:',
		'/Users/dev/My Project/Shaders/Shared.h:14:9: error: unknown type name \'bad_type\'',
		'<stdin>:23:12: warning: unused variable \'tmp\' [-Wunused-variable]',
		'<stdin>:27:5: error: no matching function for call to \'dot\'',
		'/Applications/Xcode.app/Contents/Developer/metal/metal_geometric:42:1: note: candidate function not viable: requires 2 arguments, but 1 was provided',
		'<stdin>:30:1: fatal error: too many errors emitted, stopping now [-ferror-limit=]',
	].join('\n');

	const diags = parseMetalDiagnostics(stderr, targetFile);
	assert.equal(diags.length, 4);

	// 1) Error inside included header
	assert.equal(diags[0].filePath, '/Users/dev/My Project/Shaders/Shared.h');
	assert.equal(diags[0].isTargetFile, false);
	assert.equal(diags[0].line, 14);
	assert.equal(diags[0].column, 9);
	assert.equal(diags[0].severity, 'error');
	assert.equal(diags[0].message, "unknown type name 'bad_type'");

	// 2) Warning in <stdin> with -W code
	assert.equal(diags[1].filePath, targetFile);
	assert.equal(diags[1].isTargetFile, true);
	assert.equal(diags[1].line, 23);
	assert.equal(diags[1].column, 12);
	assert.equal(diags[1].severity, 'warning');
	assert.equal(diags[1].message, "unused variable 'tmp'");
	assert.equal(diags[1].code, '-Wunused-variable');

	// 3) Error in <stdin> with attached related note
	assert.equal(diags[2].severity, 'error');
	assert.equal(diags[2].line, 27);
	assert.equal(diags[2].related.length, 1);
	assert.equal(diags[2].related[0].line, 42);
	assert.equal(
		diags[2].related[0].filePath,
		'/Applications/Xcode.app/Contents/Developer/metal/metal_geometric'
	);

	// 4) Fatal error mapped to error severity
	assert.equal(diags[3].severity, 'error');
	assert.equal(diags[3].line, 30);
});

test('classifyToolchainError detects missing Metal Toolchain, missing SDK, missing xcrun, and ignores shader errors', () => {
	const missingToolchain = classifyToolchainError(
		"error: error: cannot execute tool 'metal' due to missing Metal Toolchain; use: xcodebuild -downloadComponent MetalToolchain",
		1
	);
	assert.equal(missingToolchain?.kind, 'missing_metal_toolchain');
	assert.equal(missingToolchain?.installCommand, 'xcodebuild -downloadComponent MetalToolchain');

	const missingSdk = classifyToolchainError('xcodebuild: error: SDK "xros" cannot be located.', 1);
	assert.equal(missingSdk?.kind, 'missing_sdk');

	const missingXcrun = classifyToolchainError('', null, 'ENOENT');
	assert.equal(missingXcrun?.kind, 'missing_xcrun');

	const normalError = classifyToolchainError("<stdin>:4:1: error: expected ';'", 1);
	assert.equal(normalError, undefined);
});

test('runMetalCompiler handles missing binary and pre-aborted signals gracefully', async () => {
	const ac = new AbortController();
	ac.abort();
	const aborted = await runMetalCompiler({
		xcrunPath: '/usr/bin/xcrun',
		sourceText: 'kernel void f() {}',
		compilerOptions: {
			sdk: 'macosx',
			languageVersion: 'auto',
			includePaths: [],
			extraArgs: [],
			filePath: path.resolve('test.metal'),
		},
		signal: ac.signal,
	});
	assert.equal(aborted.cancelled, true);
	assert.deepEqual(aborted.diagnostics, []);

	const missing = await runMetalCompiler({
		xcrunPath: '/nonexistent/path/to/xcrun',
		sourceText: 'kernel void f() {}',
		compilerOptions: {
			sdk: 'macosx',
			languageVersion: 'auto',
			includePaths: [],
			extraArgs: [],
			filePath: path.resolve('test.metal'),
		},
	});
	assert.equal(missing.cancelled, false);
	assert.equal(missing.toolchainIssue?.kind, 'missing_xcrun');
});
