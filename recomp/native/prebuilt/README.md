# Prebuilt window + renderer for Windows

`windows-x64/view.dll` is `native/view.cpp` + `native/ui/ui.cpp` (font: Zen Maru Gothic, SIL OFL, `native/ui/OFL.txt`) + `native/view/dawn_gnu.cpp` + `native/view/picture.cpp` (needs Aurora's `lib` and Dawn's `include` folders) linked with [Aurora](https://github.com/encounter/aurora)
(commit f77492f, MIT, unmodified; DVD, CARD and THP parts off), cross-compiled with zig 0.17.1 (`zig c++ -target x86_64-windows-gnu`).
`libpng16.dll` and `libzlib1.dll` come from the same build. `tools/pc-run.ps1` adds `webgpu_dawn.dll`, `dxcompiler.dll`, `dxil.dll`
(github.com/encounter/dawn v20260807.225922) and `SDL3.dll` from their releases. No game code or data is in any of these files.

Statically linked, with their licenses: Aurora (MIT), abseil-cpp (Apache-2.0), fmt (MIT), FreeType (FTL), Dear ImGui (MIT),
nlohmann/json (MIT), SQLite (public domain), Tracy client (BSD-3-Clause), xxHash (BSD-2-Clause), zstd (BSD-3-Clause), magic_enum (MIT).
Copyright notices: see `NOTICES.txt`.

Rebuild: cmake with a zig toolchain file (CMAKE_C_COMPILER = `zig cc -target x86_64-windows-gnu -DNTDDI_VERSION=0x0A000000`), Release,
`-DAURORA_ENABLE_DVD=OFF -DAURORA_ENABLE_CARD=OFF -DAURORA_ENABLE_THP=OFF -DAURORA_ENABLE_TESTS=OFF -DCMAKE_DISABLE_FIND_PACKAGE_PkgConfig=TRUE`,
build target `simple`; then its link line with `-shared view.o dawn_gnu.o` instead of simple.c.obj, `-ldxgi` for `-lDXGI`, no `-lcomsuppw`.

One Dawn header needs a change before the build: in `include/dawn/native/DawnNative.h`, `DawnInstanceDescriptor`, write
`alignas(8) uint32_t additionalRuntimeSearchPathsCount`. `webgpu_dawn.dll` is built with MSVC, which puts that field at offset 16; clang's
gnu target puts it at 12 (tail padding of the base struct), and Dawn then reads a garbage pointer and crashes in `CreateInstance`.
