import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);
const vsctm = require('vscode-textmate');
const oniguruma = require('vscode-oniguruma');

const wasmPath = require.resolve('vscode-oniguruma/release/onig.wasm');
const wasmBin = fs.readFileSync(wasmPath).buffer;
await oniguruma.loadWASM(wasmBin);

const grammarPath = path.join(rootDir, 'syntaxes', 'metal.tmLanguage.json');
const rawGrammar = fs.readFileSync(grammarPath, 'utf8');

const registry = new vsctm.Registry({
	onigLib: Promise.resolve({
		createOnigScanner: (patterns) => new oniguruma.OnigScanner(patterns),
		createOnigString: (str) => new oniguruma.OnigString(str),
	}),
	loadGrammar: async (scopeName) => {
		if (scopeName === 'source.metal') {
			return vsctm.parseRawGrammar(rawGrammar, grammarPath);
		}
		return null;
	},
});

const grammar = await registry.loadGrammar('source.metal');
assert.ok(grammar, 'Failed to load source.metal grammar');

function tokenize(source) {
	const lines = source.split('\n');
	let ruleStack = vsctm.INITIAL;
	const tokens = [];
	for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
		const line = lines[lineIdx];
		const result = grammar.tokenizeLine(line, ruleStack);
		ruleStack = result.ruleStack;
		for (const tok of result.tokens) {
			const text = line.slice(tok.startIndex, tok.endIndex);
			if (text.trim().length > 0) {
				tokens.push({
					line: lineIdx + 1,
					text,
					scopes: tok.scopes,
				});
			}
		}
	}
	return tokens;
}

function findToken(tokens, text, occurrence = 0) {
	const matches = tokens.filter((t) => t.text === text || t.text.trim() === text);
	assert.ok(
		matches.length > occurrence,
		`Expected at least ${occurrence + 1} token(s) with text ${JSON.stringify(text)}, found ${matches.length}.\nTokens: ${JSON.stringify(tokens.map((t) => [t.text, t.scopes.at(-1)]))}`
	);
	return matches[occurrence];
}

function assertHasScope(tokens, text, scopePrefix, occurrence = 0) {
	const tok = findToken(tokens, text, occurrence);
	const matched = tok.scopes.some((s) => s === scopePrefix || s.startsWith(scopePrefix + '.'));
	assert.ok(
		matched,
		`Token ${JSON.stringify(text)} (line ${tok.line}) expected scope starting with ${JSON.stringify(scopePrefix)}, got ${JSON.stringify(tok.scopes)}`
	);
}

function assertNotScope(tokens, text, scopePrefix, occurrence = 0) {
	const tok = findToken(tokens, text, occurrence);
	const matched = tok.scopes.some((s) => s === scopePrefix || s.startsWith(scopePrefix + '.'));
	assert.ok(
		!matched,
		`Token ${JSON.stringify(text)} (line ${tok.line}) should NOT have scope ${JSON.stringify(scopePrefix)}, got ${JSON.stringify(tok.scopes)}`
	);
}

test('extension manifests are valid JSON with expected Metal configuration', () => {
	const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
	const langCfg = JSON.parse(fs.readFileSync(path.join(rootDir, 'language-configuration.json'), 'utf8'));

	assert.equal(pkg.name, 'metal-for-vscode-revised');
	assert.equal(pkg.displayName, 'Metal for VS Code Revised');
	assert.equal(pkg.license, 'MIT');
	assert.ok(fs.existsSync(path.join(rootDir, pkg.icon)), `Missing icon file: ${pkg.icon}`);
	assert.equal(pkg.contributes.languages[0].id, 'metal');
	assert.ok(pkg.contributes.languages[0].extensions.includes('.metal'));
	assert.ok(pkg.contributes.languages[0].extensions.includes('.msl'));
	assert.equal(pkg.contributes.grammars[0].scopeName, 'source.metal');
	assert.ok(langCfg.comments.lineComment === '//');
	assert.ok(langCfg.indentationRules);
	assert.ok(langCfg.folding);
});

test('preprocessor directives, headers, macros, and comments', () => {
	const code = `/**
 * Doc block comment
 */
/// Line doc comment
// Regular comment
#include <metal_stdlib>
#include <MetalPerformancePrimitives/MetalPerformancePrimitives.h>
#import "SharedTypes.h"
#if defined(__METAL_VERSION__) && __METAL_VERSION__ >= 410
#define SQUARE(x) ((x) * (x))
#pragma clang loop unroll(full)
#endif`;

	const tokens = tokenize(code);
	assertHasScope(tokens, '* Doc block comment', 'comment.block.documentation.metal');
	assertHasScope(tokens, 'Line doc comment', 'comment.line.documentation.metal');
	assertHasScope(tokens, 'Regular comment', 'comment.line.double-slash.metal');
	assertHasScope(tokens, '#include', 'keyword.control.directive.include.metal');
	assertHasScope(tokens, '<metal_stdlib>', 'string.quoted.other.lt-gt.include.metal');
	assertHasScope(tokens, '<MetalPerformancePrimitives/MetalPerformancePrimitives.h>', 'string.quoted.other.lt-gt.include.metal');
	assertHasScope(tokens, '#import', 'keyword.control.directive.include.metal');
	assertHasScope(tokens, '"SharedTypes.h"', 'string.quoted.double.include.metal');
	assertHasScope(tokens, '#if', 'keyword.control.directive.conditional.metal');
	assertHasScope(tokens, 'defined', 'keyword.control.directive.defined.metal');
	assertHasScope(tokens, '__METAL_VERSION__', 'support.constant.preprocessor.metal');
	assertHasScope(tokens, '#define', 'keyword.control.directive.define.metal');
	assertHasScope(tokens, 'SQUARE', 'entity.name.function.preprocessor.metal');
	assertHasScope(tokens, '#pragma', 'keyword.control.directive.pragma.metal');
	assertHasScope(tokens, '#endif', 'keyword.control.directive.conditional.metal');
});

test('vertex & fragment shaders, Metal 4 per-vertex values, interpolant, samplers, and attributes', () => {
	const code = `using namespace metal;

struct alignas(16) Uniforms {
	float4x4 viewProj;
	half3x3 normalMat;
};

struct FragIn {
	float4 position [[position, invariant]];
	float3 bary [[barycentric_coord,
		center_no_perspective]];
	interpolant<float2, interpolation::perspective> uv;
	vertex_value<float4> vcolor;
};

constexpr sampler linSampler(
	coord::normalized,
	address::clamp_to_edge,
	filter::linear,
	reduction::minimum,
	bias(0.5f)
);

[[fragment, early_fragment_tests]]
half4 fragMain(
	FragIn in [[stage_in]],
	texture2d<half, access::sample> albedo [[texture(0)]],
	depth2d_ms<float, access::read> depthTex [[texture(1)]],
	constant Uniforms& u [[buffer(0)]]
) {
	float2 uv = in.uv.interpolate_at_center();
	float4 c0 = in.vcolor.get(vertex_index::first);
	half4 tex = albedo.sample(linSampler, uv, level(0.0f));
	if (tex.a < 0.01h) {
		discard_fragment();
	}
	return tex * half4(c0);
}`;

	const tokens = tokenize(code);
	assertHasScope(tokens, 'using', 'keyword.other.using.metal');
	assertHasScope(tokens, 'namespace', 'storage.type.namespace.metal');
	assertHasScope(tokens, 'metal', 'entity.name.namespace.metal');
	assertNotScope(tokens, ';', 'entity.name.namespace.metal');

	assertHasScope(tokens, 'struct', 'storage.type.struct.metal');
	assertHasScope(tokens, 'alignas', 'storage.modifier.metal');
	assertHasScope(tokens, '16', 'constant.numeric.integer.metal');
	assertHasScope(tokens, 'Uniforms', 'entity.name.type.struct.metal');
	assertHasScope(tokens, 'float4x4', 'storage.type.matrix.metal');
	assertHasScope(tokens, 'half3x3', 'storage.type.matrix.metal');

	assertHasScope(tokens, 'position', 'support.type.attribute.metal', 1);
	assertHasScope(tokens, 'invariant', 'support.type.attribute.metal');
	assertHasScope(tokens, 'barycentric_coord', 'support.type.attribute.metal');
	assertHasScope(tokens, 'center_no_perspective', 'support.type.attribute.metal');

	assertHasScope(tokens, 'interpolant', 'support.type.metal');
	assertHasScope(tokens, 'interpolation', 'support.namespace.metal');
	assertHasScope(tokens, 'perspective', 'support.constant.enum.metal');
	assertHasScope(tokens, 'vertex_value', 'support.type.metal');
	assertHasScope(tokens, 'vertex_index', 'support.namespace.metal');
	assertHasScope(tokens, 'first', 'support.constant.enum.metal');

	assertHasScope(tokens, 'sampler', 'support.type.texture.metal');
	assertHasScope(tokens, 'coord', 'support.namespace.metal');
	assertHasScope(tokens, 'normalized', 'support.constant.enum.metal');
	assertHasScope(tokens, 'address', 'support.namespace.metal');
	assertHasScope(tokens, 'clamp_to_edge', 'support.constant.enum.metal');
	assertHasScope(tokens, 'filter', 'support.namespace.metal');
	assertHasScope(tokens, 'linear', 'support.constant.enum.metal');
	assertHasScope(tokens, 'reduction', 'support.namespace.metal');
	assertHasScope(tokens, 'minimum', 'support.constant.enum.metal');
	assertHasScope(tokens, 'bias', 'support.type.enum.metal');

	assertHasScope(tokens, 'fragment', 'support.type.attribute.metal');
	assertHasScope(tokens, 'early_fragment_tests', 'support.type.attribute.metal');
	assertHasScope(tokens, 'fragMain', 'entity.name.function.metal');
	assertHasScope(tokens, 'stage_in', 'support.type.attribute.metal');
	assertHasScope(tokens, 'texture2d', 'support.type.texture.metal');
	assertHasScope(tokens, 'depth2d_ms', 'support.type.texture.metal');
	assertHasScope(tokens, 'access', 'support.namespace.metal');
	assertHasScope(tokens, 'sample', 'support.constant.enum.metal', 0);
	assertHasScope(tokens, 'constant', 'storage.modifier.address-space.metal');

	assertHasScope(tokens, 'interpolate_at_center', 'entity.name.function.member.metal');
	assertHasScope(tokens, 'sample', 'entity.name.function.member.metal', 1);
	assertHasScope(tokens, 'level', 'support.type.enum.metal');
	assertHasScope(tokens, '0.01h', 'constant.numeric.float.metal');
	assertHasScope(tokens, 'discard_fragment', 'support.function.metal');
});

test('compute, bfloat, simdgroup matrix, coherency, memory_order, deinterleave, and os_log', () => {
	const code = `[[kernel, max_total_threads_per_threadgroup(256)]]
void computeMain(
	coherent(device) device bfloat4* out [[buffer(0)]],
	texture2d<float, access::read_write, memory_coherence_device> img [[texture(0)]],
	device atomic_uint* counter [[buffer(1)]],
	uint tid [[thread_position_in_grid]]
) {
	simdgroup_bfloat8x8 matA, matB, matC;
	simdgroup_load(matA, reinterpret_cast<const device bfloat*>(out), 8);
	simdgroup_multiply_accumulate(matC, matA, matB, matC);
	atomic_fetch_add_explicit(counter, 1u, memory_order_acquire);
	atomic_thread_fence(mem_flags::mem_device, memory_order_release, thread_scope_device);
	threadgroup_barrier(mem_flags::mem_threadgroup);
	uint2 d = deinterleave(tid);
	uint packed = pack_float_to_snorm10a2(float4(0.5f, 0.25f, -0.5f, 1.0f));
	os_log_default.log_info("tid=%u packed=0x%x\\n", d.x, packed);
}`;

	const tokens = tokenize(code);
	assertHasScope(tokens, 'kernel', 'support.type.attribute.metal');
	assertHasScope(tokens, 'max_total_threads_per_threadgroup', 'support.type.attribute.metal');
	assertHasScope(tokens, 'coherent', 'storage.modifier.metal');
	assertHasScope(tokens, 'device', 'storage.modifier.address-space.metal');
	assertHasScope(tokens, 'bfloat4', 'storage.type.vector.metal');
	assertHasScope(tokens, 'memory_coherence_device', 'support.constant.metal');
	assertHasScope(tokens, 'atomic_uint', 'support.type.atomic.metal');
	assertHasScope(tokens, 'thread_position_in_grid', 'support.type.attribute.metal');
	assertHasScope(tokens, 'simdgroup_bfloat8x8', 'storage.type.matrix.metal');
	assertHasScope(tokens, 'simdgroup_load', 'support.function.metal');
	assertHasScope(tokens, 'simdgroup_multiply_accumulate', 'support.function.metal');
	assertHasScope(tokens, 'atomic_fetch_add_explicit', 'support.function.metal');
	assertHasScope(tokens, 'memory_order_acquire', 'support.constant.metal');
	assertHasScope(tokens, 'atomic_thread_fence', 'support.function.metal');
	assertHasScope(tokens, 'mem_device', 'support.constant.enum.metal');
	assertHasScope(tokens, 'memory_order_release', 'support.constant.metal');
	assertHasScope(tokens, 'thread_scope_device', 'support.constant.metal');
	assertHasScope(tokens, 'threadgroup_barrier', 'support.function.metal');
	assertHasScope(tokens, 'deinterleave', 'support.function.metal');
	assertHasScope(tokens, 'pack_float_to_snorm10a2', 'support.function.metal');
	assertHasScope(tokens, 'os_log_default', 'support.constant.metal');
	assertHasScope(tokens, '%u', 'constant.other.placeholder.metal');
	assertHasScope(tokens, '%x', 'constant.other.placeholder.metal');
	assertHasScope(tokens, '\\n', 'constant.character.escape.metal');
});

test('mesh and object shaders distinguish mesh stage keyword vs mesh<...> type', () => {
	const code = `struct Payload { float3 center; };
struct VertexOut { float4 pos [[position]]; };
struct PrimOut { bool culled [[primitive_culled]]; };

[[object, max_total_threadgroups_per_mesh_grid(16)]]
void objectMain(
	object_data Payload& payload [[payload]],
	mesh_grid_properties mgp
) {
	mgp.set_threadgroups_per_grid(uint3(1, 1, 1));
}

mesh void meshMain(
	mesh<VertexOut, PrimOut, 64, 64, topology::triangle> output,
	const object_data Payload& payload [[payload]]
) {
	output.set_primitive_count(1);
}`;

	const tokens = tokenize(code);
	assertHasScope(tokens, 'object', 'support.type.attribute.metal');
	assertHasScope(tokens, 'max_total_threadgroups_per_mesh_grid', 'support.type.attribute.metal');
	assertHasScope(tokens, 'object_data', 'storage.modifier.address-space.metal');
	assertHasScope(tokens, 'mesh_grid_properties', 'support.type.metal');
	assertHasScope(tokens, 'primitive_culled', 'support.type.attribute.metal');

	// First `mesh` is stage qualifier before `void`, second `mesh` is template type `mesh<...>`
	assertHasScope(tokens, 'mesh', 'storage.modifier.stage.metal', 0);
	assertHasScope(tokens, 'mesh', 'support.type.metal', 1);
	assertHasScope(tokens, 'topology', 'support.namespace.metal');
});

test('ray tracing shaders including Metal 4 / 4.1 intersection_function_buffer and function_id', () => {
	const code = `using namespace raytracing;

[[intersection(triangle, instancing, curve_data)]]
bool myIntersection(
	float3 origin [[origin]],
	float curveParam [[curve_parameter]],
	uint fnId [[function_id]],
	ray_data float4& payload [[payload]]
) {
	return true;
}

kernel void traceRays(
	instance_acceleration_structure accel [[buffer(0)]],
	intersection_function_buffer ifb [[buffer(1)]]
) {
	ray r;
	intersector<triangle_data, instancing> inter;
	auto result = inter.intersect(r, accel, ifb);
	float d = result.distance;
}`;

	const tokens = tokenize(code);
	assertHasScope(tokens, 'raytracing', 'entity.name.namespace.metal');
	assertHasScope(tokens, 'intersection', 'support.type.attribute.metal');
	assertHasScope(tokens, 'triangle', 'support.constant.attribute-parameter.metal');
	assertHasScope(tokens, 'instancing', 'support.constant.attribute-parameter.metal');
	assertHasScope(tokens, 'curve_data', 'support.constant.attribute-parameter.metal');
	assertHasScope(tokens, 'curve_parameter', 'support.type.attribute.metal');
	assertHasScope(tokens, 'function_id', 'support.type.attribute.metal');
	assertHasScope(tokens, 'ray_data', 'storage.modifier.address-space.metal');
	assertHasScope(tokens, 'instance_acceleration_structure', 'support.type.raytracing.metal');
	assertHasScope(tokens, 'intersection_function_buffer', 'support.type.raytracing.metal');
	assertHasScope(tokens, 'ray', 'support.type.raytracing.metal');
	assertHasScope(tokens, 'intersector', 'support.type.raytracing.metal');
	assertHasScope(tokens, 'distance', 'variable.other.member.metal');
});

test('Metal 4.0 and 4.1 tensors, packed numeric block-scaling formats, and MPP tensor_ops', () => {
	const code = `#include <metal_tensor>
#include <metal_packed_numeric>
#include <MetalPerformancePrimitives/MetalPerformancePrimitives.h>

template <class Extents, class Descriptor>
using mxfp4_tensor = tensor<
	device metal_fp4_e2m1_format,
	Extents,
	Descriptor,
	tensor_blockwise<tensor_plane_scales, device metal_fp8_ue8m0_format, extents<size_t, 32, 1>>
>;

kernel void mlMatmul(
	tensor<device half, dextents<int32_t, 2>> A [[buffer(0)]],
	mxfp4_tensor<dextents<int32_t, 2>, tensor_inline> B [[buffer(1)]],
	tensor<device float, dextents<int32_t, 2>> C [[buffer(2)]]
) {
	packed_numeric_type<metal_fp8_e4m3_format, 4> fp8val;
	vec<float, 4> fvec = unpack<float>(fp8val);
	auto repacked = pack<metal_fp8_e4m3_format, rounding_mode::to_nearest_even, saturation_mode::saturate>(fvec);

	constexpr auto desc = mpp::tensor_ops::matmul2d_descriptor(
		64, 64, mpp::tensor_ops::dynamic_length_v<int>,
		false, false, false,
		mpp::tensor_ops::matmul2d_descriptor::mode::multiply_accumulate
	);
	mpp::tensor_ops::matmul2d<desc, mpp::tensor_ops::execution_simdgroups<4>> op;
	auto cTile = op.get_destination_cooperative_tensor<decltype(A), decltype(B), float>();
	auto rTile = op.get_row_reduction_destination_cooperative_tensor<decltype(A), decltype(B), float>();
	op.run(A, B, cTile);

	auto identity = metal::numeric_limits<float>::lowest();
	reduce_rows(cTile, rTile, mpp::tensor_ops::reduction_operation::min, identity);
	reduce_columns(cTile, rTile, mpp::tensor_ops::reduction_operation::sum,
		mpp::tensor_ops::reduction_operation_identity<float>::sum_identity);
	if (mpp::tensor_ops::is_iterator_compatible(cTile, rTile)) {
		auto s = B.get<tensor_plane_scales>(0, 0);
	}

	constexpr auto convDesc = mpp::tensor_ops::convolution2d_descriptor(
		int4(1, 16, 16, 32), int4(1, 16, 16, 16), int2(3, 3),
		mpp::tensor_ops::convolution2d_activation_layout::nhwc,
		mpp::tensor_ops::convolution2d_weights_layout::hwio,
		int2(1, 1), int2(1, 1), 1, false,
		mpp::tensor_ops::convolution2d_descriptor::mode::multiply
	);
	mpp::tensor_ops::convolution2d<convDesc, mpp::tensor_ops::execution_simdgroups<4>> convOp;
}`;

	const tokens = tokenize(code);
	assertHasScope(tokens, '<metal_tensor>', 'string.quoted.other.lt-gt.include.metal');
	assertHasScope(tokens, '<metal_packed_numeric>', 'string.quoted.other.lt-gt.include.metal');
	assertHasScope(tokens, 'tensor', 'support.type.tensor.metal');
	assertHasScope(tokens, 'dextents', 'support.type.tensor.metal');
	assertHasScope(tokens, 'tensor_blockwise', 'support.type.tensor.metal');
	assertHasScope(tokens, 'tensor_plane_scales', 'support.type.tensor.metal');
	assertHasScope(tokens, 'metal_fp4_e2m1_format', 'support.type.tensor.metal');
	assertHasScope(tokens, 'metal_fp8_ue8m0_format', 'support.type.tensor.metal');
	assertHasScope(tokens, 'tensor_inline', 'support.type.tensor.metal');
	assertHasScope(tokens, 'packed_numeric_type', 'support.type.tensor.metal');
	assertHasScope(tokens, 'metal_fp8_e4m3_format', 'support.type.tensor.metal');
	assertHasScope(tokens, 'unpack', 'support.function.metal');
	assertHasScope(tokens, 'pack', 'support.function.metal');
	assertHasScope(tokens, 'rounding_mode', 'support.namespace.metal');
	assertHasScope(tokens, 'to_nearest_even', 'support.constant.enum.metal');
	assertHasScope(tokens, 'saturation_mode', 'support.namespace.metal');
	assertHasScope(tokens, 'saturate', 'support.constant.enum.metal');
	assertHasScope(tokens, 'mpp', 'support.namespace.metal');
	assertHasScope(tokens, 'tensor_ops', 'support.namespace.metal');
	assertHasScope(tokens, 'matmul2d_descriptor', 'support.type.tensor.metal', 0);
	assertHasScope(tokens, 'matmul2d_descriptor', 'support.type.tensor.metal', 1);
	assertHasScope(tokens, 'mode', 'support.namespace.metal', 0);
	assertHasScope(tokens, 'multiply_accumulate', 'support.constant.enum.metal');
	assertHasScope(tokens, 'dynamic_length_v', 'support.constant.metal');
	assertHasScope(tokens, 'matmul2d', 'support.type.tensor.metal');
	assertHasScope(tokens, 'execution_simdgroups', 'support.type.tensor.metal');
	assertHasScope(tokens, 'get_destination_cooperative_tensor', 'entity.name.function.member.metal');
	assertHasScope(tokens, 'decltype', 'storage.type.metal');
	assertHasScope(tokens, 'numeric_limits', 'support.type.metal');
	assertHasScope(tokens, 'reduce_rows', 'support.function.metal');
	assertHasScope(tokens, 'reduce_columns', 'support.function.metal');
	assertHasScope(tokens, 'reduction_operation', 'support.namespace.metal');
	assertHasScope(tokens, 'reduction_operation_identity', 'support.type.tensor.metal');
	assertHasScope(tokens, 'sum_identity', 'support.constant.metal');
	assertHasScope(tokens, 'is_iterator_compatible', 'support.function.metal');
	assertHasScope(tokens, 'get', 'entity.name.function.member.metal');
	assertHasScope(tokens, 'convolution2d_descriptor', 'support.type.tensor.metal', 0);
	assertHasScope(tokens, 'convolution2d_descriptor', 'support.type.tensor.metal', 1);
	assertHasScope(tokens, 'convolution2d_activation_layout', 'support.namespace.metal');
	assertHasScope(tokens, 'nhwc', 'support.constant.enum.metal');
	assertHasScope(tokens, 'convolution2d_weights_layout', 'support.namespace.metal');
	assertHasScope(tokens, 'hwio', 'support.constant.enum.metal');
	assertHasScope(tokens, 'multiply', 'support.constant.enum.metal');
	assertHasScope(tokens, 'convolution2d', 'support.type.tensor.metal');
});

test('C++17 features, numeric literals, and regression tests for legacy grammar bugs', () => {
	const code = `enum class Mode : uint { Fast = 0b1010'0101u, Precise = 0xdeadbeefUL };

template <typename... Args>
void helper(thread void* mem, Args... args) {
	if constexpr (sizeof...(args) > 0) {
		float h = 0x1.fp+3f;
		float zero = 0.;
		float halfVal = .5h;
		bfloat bf = 1.25bf;
		float bias = 0.01f;
		float2 coord = float2(0.0f);
		int float444 = 1;
		int textured = 2;
		auto* p = new (mem) float4(1.0f);
		uint bits = as_type<uint>(h);
		return;
	}
}`;

	const tokens = tokenize(code);
	assertHasScope(tokens, 'enum', 'storage.type.enum.metal');
	assertHasScope(tokens, 'class', 'storage.type.enum.metal');
	assertHasScope(tokens, 'Mode', 'entity.name.type.enum.metal');
	assertHasScope(tokens, "0b1010'0101u", 'constant.numeric.integer.binary.metal');
	assertHasScope(tokens, '0xdeadbeefUL', 'constant.numeric.integer.hex.metal');
	assertHasScope(tokens, '...', 'keyword.operator.ellipsis.metal');
	assertHasScope(tokens, 'if', 'keyword.control.metal');
	assertNotScope(tokens, 'if', 'entity.name.function.metal');
	assertHasScope(tokens, 'constexpr', 'storage.modifier.metal');
	assertHasScope(tokens, '0x1.fp+3f', 'constant.numeric.float.hex.metal');
	assertHasScope(tokens, '0.', 'constant.numeric.float.metal');
	assertHasScope(tokens, '.5h', 'constant.numeric.float.metal');
	assertHasScope(tokens, '1.25bf', 'constant.numeric.float.metal');

	// Regression checks: common variable names & invalid type suffixes must NOT match built-in types
	assertNotScope(tokens, 'bias', 'support.type');
	assertNotScope(tokens, 'coord', 'support.type');
	assertNotScope(tokens, 'coord', 'support.namespace');
	assertNotScope(tokens, 'float444', 'storage.type');
	assertNotScope(tokens, 'textured', 'support.type');

	// Placement new & as_type
	assertHasScope(tokens, 'new', 'keyword.operator.word.metal');
	assertHasScope(tokens, 'as_type', 'keyword.operator.word.metal');
	assertHasScope(tokens, 'return', 'keyword.control.metal');
});

test('multi-line macro continuations, escaped quotes, and C++17 raw strings', () => {
	const code = `#define CLAMP01(x) \\
	clamp((x), 0.0f, 1.0f)

constant char msg[] = "hello \\"metal\\"";
constant char raw[] = R"msl(line with "quotes")msl";`;

	const tokens = tokenize(code);
	assertHasScope(tokens, '#define', 'keyword.control.directive.define.metal');
	assertHasScope(tokens, 'CLAMP01', 'entity.name.function.preprocessor.metal');
	assertHasScope(tokens, '\\', 'constant.character.escape.line-continuation.metal');
	assertHasScope(tokens, 'clamp', 'support.function.metal');
	assertHasScope(tokens, '\\"', 'constant.character.escape.metal');
	assertHasScope(tokens, 'line with "quotes"', 'string.quoted.double.raw.metal');
});
