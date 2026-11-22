/** @type {import('next').NextConfig} */
const nextConfig = {
  // 这些包仅在服务端使用，交由 Node 运行时处理，不参与打包。
  serverExternalPackages: ["pdfjs-dist", "mammoth", "sqlite-vec", "@earendil-works/pi-coding-agent"],
  experimental: {
    // 允许处理本地需求文档上传（体积上限）。
    serverActions: {
      bodySizeLimit: "16mb",
    },
  },
};

export default nextConfig;
