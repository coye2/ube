/* One texture that is filled again and again: pictures the game makes itself in display memory (videos). Uses Aurora's own device and worker. */
#include "gfx/render_worker.hpp"
#include "webgpu/gpu.hpp"
#include <cstring>
#include <memory>
#include <vector>
unsigned long long picture_texture(uint32_t w, uint32_t h, const uint8_t *rgba) {
  static wgpu::Texture tex; static wgpu::TextureView view; static uint32_t tw, th;
  if (!aurora::webgpu::g_device) return 0;
  const wgpu::Extent3D size{w, h, 1};
  if (!tex || tw != w || th != h) {
    if (tex) aurora::gfx::render_worker::synchronize();
    wgpu::TextureDescriptor d{}; d.label = "picture"; d.usage = wgpu::TextureUsage::TextureBinding | wgpu::TextureUsage::CopyDst; d.size = size; d.format = wgpu::TextureFormat::RGBA8Unorm;
    static std::vector<wgpu::Texture> old; if (tex) old.push_back(tex);                       /* may still be drawn with */
    static std::vector<wgpu::TextureView> oldv; if (view) oldv.push_back(view);
    tex = aurora::webgpu::g_device.CreateTexture(&d); view = tex.CreateView(); tw = w; th = h;
  }
  auto px = std::make_shared<std::vector<uint8_t>>(rgba, rgba + (size_t)w * h * 4);
  aurora::gfx::render_worker::enqueue_work([t = tex, px, size] {
    wgpu::TexelCopyTextureInfo to{}; to.texture = t; wgpu::TexelCopyBufferLayout l{}; l.bytesPerRow = size.width * 4; l.rowsPerImage = size.height;
    aurora::webgpu::g_queue.WriteTexture(&to, px->data(), px->size(), &l, &size);
  });
  return (unsigned long long)view.Get();
}
