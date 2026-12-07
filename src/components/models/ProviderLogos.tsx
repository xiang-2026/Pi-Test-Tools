// 内置模型供应商的彩色图标（设置页模型列表与详情使用）。
// 资源来自 LobeHub Icons（https://github.com/lobehub/lobe-icons，MIT 许可），
// 已随项目存放在 public/provider-icons/，运行时按静态图片加载，不依赖外部 CDN。
interface LogoProps {
  size?: number;
}

function ProviderImg({ size = 16, src }: LogoProps & { src: string }) {
  return (
    <img
      src={src}
      width={size}
      height={size}
      alt=""
      aria-hidden="true"
      draggable={false}
      style={{ display: "block", objectFit: "contain", flex: "none" }}
    />
  );
}

export function DeepSeekLogo({ size = 16 }: LogoProps) {
  return <ProviderImg size={size} src="/provider-icons/deepseek.svg" />;
}

export function QwenLogo({ size = 16 }: LogoProps) {
  return <ProviderImg size={size} src="/provider-icons/qwen.svg" />;
}

export function SiliconFlowLogo({ size = 16 }: LogoProps) {
  return <ProviderImg size={size} src="/provider-icons/siliconflow.svg" />;
}

export function BigModelLogo({ size = 16 }: LogoProps) {
  return <ProviderImg size={size} src="/provider-icons/bigmodel.svg" />;
}
