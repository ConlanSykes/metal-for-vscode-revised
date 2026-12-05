# Change Log

All notable changes to **Metal for VS Code Revised** will be documented in this file.

Original source: [tdecroyere/vscode-metal-shader](https://github.com/tdecroyere/vscode-metal-shader) by Thomas Decroyère.

## [1.1.0] - 2026-12-05
### Added
- **Live Metal compiler diagnostics on macOS** powered by Apple's `xcrun metal -fsyntax-only`:
  - Checks live unsaved buffers (`onType`, debounced) and saved files (`onSave`) with inline error/warning squiggles, `-W` diagnostic codes, and clickable `note:` related information (including errors in `#include`d headers)
  - Status bar indicator showing active SDK / MSL standard and error/warning count
  - Configurable settings: `metal.diagnostics.enable`, `metal.diagnostics.run`, `metal.diagnostics.debounceMs`, `metal.compiler.sdk`, `metal.compiler.languageVersion` (`auto`, `metal2.4`–`metal4.1`), `metal.compiler.includePaths` (`${workspaceFolder}` / `${fileDirname}`), `metal.compiler.extraArgs`, and `metal.compiler.xcrunPath`
  - Commands: **Metal: Check Current Shader** and **Metal: Check Compiler Toolchain**
  - Actionable one-time guidance if Xcode's Metal Toolchain component is missing (`xcodebuild -downloadComponent MetalToolchain`), and silent syntax-only fallback on Windows/Linux
- Unit tests for compiler argument construction, Clang/Metal diagnostic parsing, toolchain classification, and process cancellation (`test/diagnostics.test.mjs`)

## [1.0.0] - 2026-12-05
### Added
- Complete rewrite of the TextMate grammar supporting **Metal Shading Language 1.0 – 4.1** (C++17):
  - All shader stages (`vertex`, `fragment`, `kernel`, `object`, `mesh`, `visible`, `stitchable`, `intersection`) and address spaces (`device`, `constant`, `thread`, `threadgroup`, `threadgroup_imageblock`, `ray_data`, `object_data`)
  - Complete scalar, vector, packed vector, `bfloat`, matrix (`half`/`float` `2x2`–`4x4`), `simdgroup_matrix`, atomic, pixel, texture, depth texture, sampler (including Metal 4 `reduction` & `bias`), imageblock, `interpolant`, `vertex_value`, mesh shader, indirect command buffer, and ray-tracing types
  - Full Metal 4.0 & 4.1 ML support: `tensor`, `tensor_blockwise`, `tensor_plane_data`, `tensor_plane_scales`, `cooperative_tensor`, `extents`, `dextents`, `packed_numeric_type` block-scaling formats (`metal_fp4_e2m1_format`, `metal_fp8_e4m3_format`, `metal_fp8_e5m2_format`, `metal_fp8_ue8m0_format`, `int4b_format`, `uint4b_format`, `int2b_format`, `uint2b_format`), `pack`/`unpack`, and Metal Performance Primitives (`mpp::tensor_ops::matmul2d`, `convolution2d`, `reduce_rows`, `reduce_columns`, `dynamic_length_v`, `is_iterator_compatible`, `reduction_operation_identity`)
  - Memory coherency (`coherent`, `memory_coherence_device`), memory ordering (`memory_order_*`), thread scopes (`thread_scope_*`), `os_log`, `deinterleave`/`interleave`, `snorm10a2` pack/unpack, and full `[[...]]` attribute highlighting
  - Full preprocessor directive support (`#include`, `#import`, `#define`, `#undef`, `#if`/`#ifdef`/`#ifndef`/`#elif`/`#else`/`#endif`, `#pragma`, `#error`, `#warning`, `#line`, predefined `__METAL*` macros)
  - C++17 string/raw-string/char literals, format placeholders, binary/hex/hex-float/half/bfloat numeric literals, digit separators, and doc comments (`/** */`, `///`)
- Enhanced `language-configuration.json` with C-style indentation rules, doc-comment continuation, region folding, and quote auto-closing guards
- `.metal` and `.msl` file extension support
- Custom vector extension icon (`images/icon.png`)
- Automated TextMate tokenization test suite (`npm test`) and GitHub Actions CI/publish workflows

### Fixed (from original `vscode-metal-shader` v1.0.5)
- Fixed `.metal` file extension registration in `package.json` (added missing leading `.`)
- Fixed broken vector/texture regexes (`bool4*`, `texture4*d`, missing matrix types), lowercase hex matching, string/comment handling, and brittle struct/function capture rules

