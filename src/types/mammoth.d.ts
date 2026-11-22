// mammoth 未自带类型声明，这里提供最小声明（仅用到 convertToMarkdown / extractRawText）。
declare module "mammoth" {
  export interface MammothMessage {
    type: string;
    message: string;
  }
  export interface MammothResult {
    value: string;
    messages: MammothMessage[];
  }
  export interface MammothInput {
    buffer: Buffer;
  }
  export function convertToMarkdown(input: MammothInput): Promise<MammothResult>;
  export function extractRawText(input: MammothInput): Promise<MammothResult>;
  const mammoth: {
    convertToMarkdown: typeof convertToMarkdown;
    extractRawText: typeof extractRawText;
  };
  export default mammoth;
}
