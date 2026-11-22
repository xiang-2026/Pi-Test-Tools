// 内置模型供应商的行内品牌字标（设置页模型列表使用）。
// 以品牌主色 wordmark 呈现，size 为高度；宽度按字标比例换算，textLength 保证布局稳定。
interface LogoProps {
  size?: number;
}

function WordmarkLogo({ size = 16, text, color, ratio }: LogoProps & { text: string; color: string; ratio: number }) {
  const h = size;
  const w = Math.round(size * ratio);
  return (
    <svg
      width={w}
      height={h}
      viewBox={`0 0 ${ratio * 24} 24`}
      role="img"
      aria-label={text}
      aria-hidden="true"
      focusable="false"
    >
      <text
        x="50%"
        y="17.5"
        textAnchor="middle"
        textLength={ratio * 24 - 2}
        lengthAdjust="spacingAndGlyphs"
        fill={color}
        style={{ font: "800 15px 'PingFang SC', Inter, -apple-system, system-ui, sans-serif", letterSpacing: "-0.2px" }}
      >
        {text}
      </text>
    </svg>
  );
}

export function DeepSeekLogo({ size = 16 }: LogoProps) {
  return <WordmarkLogo size={size} text="DeepSeek" color="#4D6BFE" ratio={3.6} />;
}

export function QwenLogo({ size = 16 }: LogoProps) {
  return <WordmarkLogo size={size} text="Qwen" color="#6236FF" ratio={2.3} />;
}

export function SiliconFlowLogo({ size = 16 }: LogoProps) {
  return <WordmarkLogo size={size} text="SiliconFlow" color="#5865F2" ratio={4.4} />;
}

export function BigModelLogo({ size = 16 }: LogoProps) {
  return <WordmarkLogo size={size} text="BigModel" color="#3E5CFA" ratio={3.4} />;
}
