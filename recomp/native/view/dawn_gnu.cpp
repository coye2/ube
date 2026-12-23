// webgpu_dawn.dll is built with MSVC: its C interface works with any compiler, but its few C++ symbols have MSVC names.
// The only one Aurora needs is this constructor (same as src/dawn/native/DawnNative.cpp in Dawn).
#undef DAWN_NATIVE_SHARED_LIBRARY
#undef WGPU_SHARED_LIBRARY
#include <dawn/native/DawnNative.h>
namespace dawn::native { DawnInstanceDescriptor::DawnInstanceDescriptor() { sType = wgpu::SType::DawnInstanceDescriptor; } }
