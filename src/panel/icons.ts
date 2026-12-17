// Offline artwork for Orca agent IDs. Installation and launch options come from orca.agents.
import { lobeMarks } from './lobe-marks'

export type AgentBrandIcon = {
  /** d attribute of a 24x24 viewBox SVG path, for <path d={svg}> */
  svg: string
  /** Brand colour, hex such as '#D97757' */
  color: string
  /** Display name such as 'Claude' */
  label: string
  /** True for a sourced brand mark. */
  official: boolean
}

/** Simple Icons path data keyed by slug. */
const MARKS = {
  ...lobeMarks,
  /** Claude — source https://claude.ai */
  claude: 'm4.7144 15.9555 4.7174-2.6471.079-.2307-.079-.1275h-.2307l-.7893-.0486-2.6956-.0729-2.3375-.0971-2.2646-.1214-.5707-.1215-.5343-.7042.0546-.3522.4797-.3218.686.0608 1.5179.1032 2.2767.1578 1.6514.0972 2.4468.255h.3886l.0546-.1579-.1336-.0971-.1032-.0972L6.973 9.8356l-2.55-1.6879-1.3356-.9714-.7225-.4918-.3643-.4614-.1578-1.0078.6557-.7225.8803.0607.2246.0607.8925.686 1.9064 1.4754 2.4893 1.8336.3643.3035.1457-.1032.0182-.0728-.164-.2733-1.3539-2.4467-1.445-2.4893-.6435-1.032-.17-.6194c-.0607-.255-.1032-.4674-.1032-.7285L6.287.1335 6.6997 0l.9957.1336.419.3642.6192 1.4147 1.0018 2.2282 1.5543 3.0296.4553.8985.2429.8318.091.255h.1579v-.1457l.1275-1.706.2368-2.0947.2307-2.6957.0789-.7589.3764-.9107.7468-.4918.5828.2793.4797.686-.0668.4433-.2853 1.8517-.5586 2.9021-.3643 1.9429h.2125l.2429-.2429.9835-1.3053 1.6514-2.0643.7286-.8196.85-.9046.5464-.4311h1.0321l.759 1.1293-.34 1.1657-1.0625 1.3478-.8804 1.1414-1.2628 1.7-.7893 1.36.0729.1093.1882-.0183 2.8535-.607 1.5421-.2794 1.8396-.3157.8318.3886.091.3946-.3278.8075-1.967.4857-2.3072.4614-3.4364.8136-.0425.0304.0486.0607 1.5482.1457.6618.0364h1.621l3.0175.2247.7892.522.4736.6376-.079.4857-1.2142.6193-1.6393-.3886-3.825-.9107-1.3113-.3279h-.1822v.1093l1.0929 1.0686 2.0035 1.8092 2.5075 2.3314.1275.5768-.3218.4554-.34-.0486-2.2039-1.6575-.85-.7468-1.9246-1.621h-.1275v.17l.4432.6496 2.3436 3.5214.1214 1.0807-.17.3521-.6071.2125-.6679-.1214-1.3721-1.9246L14.38 17.959l-1.1414-1.9428-.1397.079-.674 7.2552-.3156.3703-.7286.2793-.6071-.4614-.3218-.7468.3218-1.4753.3886-1.9246.3157-1.53.2853-1.9004.17-.6314-.0121-.0425-.1397.0182-1.4328 1.9672-2.1796 2.9446-1.7243 1.8456-.4128.164-.7164-.3704.0667-.6618.4008-.5889 2.386-3.0357 1.4389-1.882.929-1.0868-.0062-.1579h-.0546l-6.3385 4.1164-1.1293.1457-.4857-.4554.0608-.7467.2307-.2429 1.9064-1.3114Z',
  /** Google Gemini — source https://gemini.google.com */
  googlegemini: 'M11.04 19.32Q12 21.51 12 24q0-2.49.93-4.68.96-2.19 2.58-3.81t3.81-2.55Q21.51 12 24 12q-2.49 0-4.68-.93a12.3 12.3 0 0 1-3.81-2.58 12.3 12.3 0 0 1-2.58-3.81Q12 2.49 12 0q0 2.49-.96 4.68-.93 2.19-2.55 3.81a12.3 12.3 0 0 1-3.81 2.58Q2.49 12 0 12q2.49 0 4.68.96 2.19.93 3.81 2.55t2.55 3.81',
  /** QWen — source https://qwen.ai */
  qwen: 'M23.919 14.545 20.817 9.17l1.47-2.544a.56.56 0 0 0 0-.566l-1.633-2.83a.57.57 0 0 0-.49-.283h-6.207L12.487.402a.57.57 0 0 0-.49-.284H8.732a.56.56 0 0 0-.49.284L5.139 5.775h-2.94a.56.56 0 0 0-.49.284L.077 8.887a.56.56 0 0 0 0 .567L3.18 14.83l-1.47 2.545a.56.56 0 0 0 0 .566l1.634 2.83a.57.57 0 0 0 .49.283h6.205l1.47 2.545a.57.57 0 0 0 .49.284h3.266a.57.57 0 0 0 .49-.284l3.104-5.375h2.94a.57.57 0 0 0 .49-.283l1.634-2.828a.55.55 0 0 0-.004-.568M8.733.686l1.634 2.828-1.634 2.828H21.8L20.164 9.17H7.425L5.63 6.06Zm1.306 19.801-6.205-.002 1.634-2.83h3.265L2.201 6.344h3.267q3.182 5.517 6.367 11.032zm10.124-5.66L18.53 12l-6.532 11.315-1.634-2.83c2.129-3.673 4.25-7.351 6.373-11.028h3.592l3.102 5.374z',
  /** OpenCode — source https://github.com/anomalyco/opencode/blob/1251a870cb384543c150c4a72fb101b55eec971b/packages/identity/mark.svg */
  opencode: 'M22 24H2V0h20zM17 4.8H7v14.4h10z',
  /** GitHub Copilot — source https://primer.style/foundations/icons/copilot-24 */
  githubcopilot: 'M23.922 16.997C23.061 18.492 18.063 22.02 12 22.02 5.937 22.02.939 18.492.078 16.997A.641.641 0 0 1 0 16.741v-2.869a.883.883 0 0 1 .053-.22c.372-.935 1.347-2.292 2.605-2.656.167-.429.414-1.055.644-1.517a10.098 10.098 0 0 1-.052-1.086c0-1.331.282-2.499 1.132-3.368.397-.406.89-.717 1.474-.952C7.255 2.937 9.248 1.98 11.978 1.98c2.731 0 4.767.957 6.166 2.093.584.235 1.077.546 1.474.952.85.869 1.132 2.037 1.132 3.368 0 .368-.014.733-.052 1.086.23.462.477 1.088.644 1.517 1.258.364 2.233 1.721 2.605 2.656a.841.841 0 0 1 .053.22v2.869a.641.641 0 0 1-.078.256Zm-11.75-5.992h-.344a4.359 4.359 0 0 1-.355.508c-.77.947-1.918 1.492-3.508 1.492-1.725 0-2.989-.359-3.782-1.259a2.137 2.137 0 0 1-.085-.104L4 11.746v6.585c1.435.779 4.514 2.179 8 2.179 3.486 0 6.565-1.4 8-2.179v-6.585l-.098-.104s-.033.045-.085.104c-.793.9-2.057 1.259-3.782 1.259-1.59 0-2.738-.545-3.508-1.492a4.359 4.359 0 0 1-.355-.508Zm2.328 3.25c.549 0 1 .451 1 1v2c0 .549-.451 1-1 1-.549 0-1-.451-1-1v-2c0-.549.451-1 1-1Zm-5 0c.549 0 1 .451 1 1v2c0 .549-.451 1-1 1-.549 0-1-.451-1-1v-2c0-.549.451-1 1-1Zm3.313-6.185c.136 1.057.403 1.913.878 2.497.442.544 1.134.938 2.344.938 1.573 0 2.292-.337 2.657-.751.384-.435.558-1.15.558-2.361 0-1.14-.243-1.847-.705-2.319-.477-.488-1.319-.862-2.824-1.025-1.487-.161-2.192.138-2.533.529-.269.307-.437.808-.438 1.578v.021c0 .265.021.562.063.893Zm-1.626 0c.042-.331.063-.628.063-.894v-.02c-.001-.77-.169-1.271-.438-1.578-.341-.391-1.046-.69-2.533-.529-1.505.163-2.347.537-2.824 1.025-.462.472-.705 1.179-.705 2.319 0 1.211.175 1.926.558 2.361.365.414 1.084.751 2.657.751 1.21 0 1.902-.394 2.344-.938.475-.584.742-1.44.878-2.497Z',
  /** Cursor — source https://cursor.com/brand */
  cursor: 'M11.503.131 1.891 5.678a.84.84 0 0 0-.42.726v11.188c0 .3.162.575.42.724l9.609 5.55a1 1 0 0 0 .998 0l9.61-5.55a.84.84 0 0 0 .42-.724V6.404a.84.84 0 0 0-.42-.726L12.497.131a1.01 1.01 0 0 0-.996 0M2.657 6.338h18.55c.263 0 .43.287.297.515L12.23 22.918c-.062.107-.229.064-.229-.06V12.335a.59.59 0 0 0-.295-.51l-9.11-5.257c-.109-.063-.064-.23.061-.23',
  /** Kimi — source https://moonshotai.github.io/Branding-Guide */
  kimi: 'M21.765.351C22.998.351 24 1.353 24 2.586S22.998 4.82 21.765 4.82h-1.974c-.15 0-.26-.12-.26-.26V2.586A2.237 2.237 0 0 1 21.765.35M9.41 13.388l8.447-8.377c.16-.16.07-.471-.14-.471h-4.55s-.1.02-.14.06l-9.099 9.029c-.14.14-.35.02-.35-.21V4.81c0-.15-.1-.27-.221-.27H.22c-.12 0-.22.12-.22.27v18.57c0 .15.1.27.22.27h3.137c.12 0 .22-.12.22-.27v-3.79c0-.08.03-.16.08-.21l2.826-2.796c.07-.07.16-.08.241-.03l7.546 5.551a8.9 8.9 0 0 0 4.018 1.493c.12.01.23-.11.23-.27V19.76c0-.14-.08-.25-.19-.26a5.8 5.8 0 0 1-2.355-.942l-6.533-4.73c-.14-.09-.15-.32-.03-.441',
  /** CodeBuddy — source https://www.codebuddy.cn */
  codebuddy: 'M18.636.289a1 1 0 0 0-.11 0c-.18.01-.195.02-.442.24-.716.636-1.722 2.546-2.703 5.137l-.274.72-.499.16c-1.554.498-2.934 1.128-4.157 1.893-1.174.73-1.81 1.207-2.768 2.056l-.578.51-.262-.045c-2.528-.447-4.8-.612-5.843-.43-.414.077-.757.216-.862.35-.092.12-.138.263-.138.474 0 .182.034.414.098.727.265 1.236.952 2.854 2.035 4.78l.7 1.236-.023.466c-.027.499 0 1.27.06 1.793.036.319.031.327-.135.516-.565.647-.708 1.676-.408 2.84h5.364l-.33-.57c-.64-1.108-.96-1.663-1.134-2.177a5.46 5.46 0 0 1 1.564-5.84c.408-.358.962-.678 2.072-1.32l6.38-3.683c1.11-.64 1.665-.96 2.18-1.134A5.46 5.46 0 0 1 24 10.275V6.462l-.117-.06-.504-.25-.357-.662c-.924-1.702-2.41-3.696-3.477-4.666-.4-.364-.655-.517-.91-.535M11.57 17.634a1.26 1.26 0 0 1 1.722.462l1.358 2.35c.842 1.455-1.341 2.717-2.183 1.262l-1.358-2.352a1.26 1.26 0 0 1 .461-1.722m6.802-3.926a1.26 1.26 0 0 1 1.721.46l1.358 2.352c.84 1.455-1.343 2.715-2.183 1.26l-1.358-2.35a1.26 1.26 0 0 1 .462-1.722',
  /** Xiaomi — source https://www.mi.com/global */
  xiaomi: 'M12 0C8.016 0 4.756.255 2.493 2.516.23 4.776 0 8.033 0 12.012c0 3.98.23 7.235 2.494 9.497C4.757 23.77 8.017 24 12 24c3.983 0 7.243-.23 9.506-2.491C23.77 19.247 24 15.99 24 12.012c0-3.984-.233-7.243-2.502-9.504C19.234.252 15.978 0 12 0zM4.906 7.405h5.624c1.47 0 3.007.068 3.764.827.746.746.827 2.233.83 3.676v4.54a.15.15 0 0 1-.152.147h-1.947a.15.15 0 0 1-.152-.148V11.83c-.002-.806-.048-1.634-.464-2.051-.358-.36-1.026-.441-1.72-.458H7.158a.15.15 0 0 0-.151.147v6.98a.15.15 0 0 1-.152.148H4.906a.15.15 0 0 1-.15-.148V7.554a.15.15 0 0 1 .15-.149zm12.131 0h1.949a.15.15 0 0 1 .15.15v8.892a.15.15 0 0 1-.15.148h-1.949a.15.15 0 0 1-.151-.148V7.554a.15.15 0 0 1 .151-.149zM8.92 10.948h2.046c.083 0 .15.066.15.147v5.352a.15.15 0 0 1-.15.148H8.92a.15.15 0 0 1-.152-.148v-5.352a.15.15 0 0 1 .152-.147Z',
  /** Z.ai — source https://z-cdn.chatglm.cn/z-ai/static/logo.svg */
  zdotai: 'M12.606 1.806l-1.677 2.388c-0.258 0.374-0.697 0.606-1.161 0.606h-9.162V1.794C0.594 1.806 12.606 1.806 12.606 1.806zM24 1.806L9.6 22.206 0 22.206 14.4 1.806zM11.394 22.206l1.69-2.4c0.258-0.374 0.697-0.606 1.161-0.606h9.149v3.006H11.394z',
  /** Pi — source https://pi.dev/favicon.svg */
  pi: 'M0 0v24h6v-6h6v-6H6V6h6v6h6V0Zm18 12v12h6V12Z'
} as const

// Panel-drawn marks for CLIs without a bundled monochrome asset.
const drawnMarks: Record<string, string> = {
  'claude-agent-teams': 'M10 1l1.3 6.1L15 3l-1.6 5.3 5.1-1.6-4 3.7 4.8 1.3-.5 1.6-5.8-.7 2.1 4.7-4-3-.6 6-1.9-.2-.6-6-4 3 2.2-4.9-5.6 1.1-.4-1.6 5.8-2-4.1-4 5.4 2.3L6.4 3l3 4.8z M16 16l3.7 1.5 1-2.4 1.4.5-1.3 3.3-4.9-1.6z M15 16a2 2 0 100 4 2 2 0 000-4z M21 12a2 2 0 100 4 2 2 0 000-4z M20 18a2.4 2.4 0 100 4.8 2.4 2.4 0 000-4.8z',
  'droid': 'M2 4h20v4H6v2h13v4H6v6H2z M9 16h6v4H9z',
  'omp': 'M2 5h20v3h-4v13h-4V8h-4v10H6V8H2z',
  'prime-agent': 'M3 20L12 3h5L8 20z M15 12l3-5 5 13h-6z',
  'jcode': 'M6 3h14v11a7 7 0 01-14 0h4a3 3 0 006 0V7H6z',
  'openclaude': 'M4 19L10 4h4l6 15h-4l-1.5-4.2h-5L8 19z M11 12h2l-1-3z M1 21h22v2H1z',
  'ante': 'M1 20l9-16h4l9 16h-5l-2.4-4.4H9L6.5 20z M10.7 12.5h3.2L12.3 9z',
  'reasonix': 'M2 5h11a6 6 0 013 11l5 5h-6l-6-7v-2h4a1.8 1.8 0 000-3.6H7V21H2z M19 2h3v3h-3z',
  'autohand': 'M4 13c-1-2 1-3 2-1l2 2V6a1.3 1.3 0 012.6 0v5h1V3.5a1.3 1.3 0 012.6 0v7h1V5a1.3 1.3 0 012.6 0v6h1V8a1.3 1.3 0 012.6 0v7c0 9-10 11-14 4z',
  'aider': 'M2 4h20v16H2z M4 6v12h16V6z M5 8l5 4-5 4v-3l2-1-2-1z M11 14h6v2h-6z',
  'crush': 'M2 7l5-4h10l5 4-2 9-8 6-8-6z M6 8l6 9 6-9-5 2z',
  'aug': 'M2 9l10-6 10 6v6l-10 6-10-6z M6 10v3l6 3.6 6-3.6v-3l-6 3.5z',
  'codebuff': 'M2 3l5 4h10l5-4v7l-4 4-1 6-5 2-5-2-1-6-4-4z M6 10v3l4 1v-2z M18 10l-4 2v2l4-1z',
  'freebuff': 'M2 4l5 3h10l5-3-2 7-5 2 1 3 4-1-3 5-5 2-5-2-3-5 4 1 1-3-5-2z',
  'continue': 'M2 6h8l6 6-6 6H2l6-6z M12 6h4l6 6-6 6h-4l6-6z',
  'rovo': 'M12 2l9 5v10l-9 5-9-5V7z M6 8v7.3l4.5 2.6V11z M12 5.6L8 8l4 2.3L16 8z'
}
type Brand = { label: string; color: string; mark?: keyof typeof MARKS }

/** Every agent type in the host's agent.launch / agent.resume union. */
const BRANDS: Record<string, Brand> = {
  claude: { label: 'Claude', color: '#D97757', mark: 'claude' },
  codex: { label: 'Codex', color: '#10A37F', mark: 'openai' },
  gemini: { label: 'Gemini', color: '#8E75B2', mark: 'googlegemini' },
  antigravity: { label: 'Antigravity', color: '#4285F4', mark: 'antigravity' },
  'qwen-code': { label: 'Qwen Code', color: '#6950EF', mark: 'qwen' },
  opencode: { label: 'OpenCode', color: '#000000', mark: 'opencode' },
  opencode2: { label: 'OpenCode 2', color: '#000000', mark: 'opencode' },
  copilot: { label: 'Copilot', color: '#000000', mark: 'githubcopilot' },
  cursor: { label: 'Cursor', color: '#000000', mark: 'cursor' },
  kimi: { label: 'Kimi', color: '#000000', mark: 'kimi' },
  droid: { label: 'Droid', color: '#D97706' },
  grok: { label: 'Grok', color: '#111827', mark: 'grok' },
  codebuddy: { label: 'CodeBuddy', color: '#6C4DFF', mark: 'codebuddy' },
  qoder: { label: 'Qoder', color: '#0F766E', mark: 'qoder' },
  'qoder-cn': { label: 'Qoder CN', color: '#0D9488', mark: 'qoder' },
  'mimo-code': { label: 'MiMo Code', color: '#FF6900', mark: 'xiaomi' },
  devin: { label: 'Devin', color: '#0F172A', mark: 'devin' },
  omp: { label: 'OMP', color: '#059669' },
  'prime-agent': { label: 'Prime Agent', color: '#B45309' },
  muse: { label: 'Muse', color: '#9333EA', mark: 'muse' },
  zcode: { label: 'Z Code', color: '#2D2D2D', mark: 'zdotai' },
  dsh: { label: 'DSH', color: '#64748B', mark: 'deepseek' },
  jcode: { label: 'JCode', color: '#0891B2' },
  kiro: { label: 'Kiro', color: '#7C2D12', mark: 'kiro' },
  hermes: { label: 'Hermes', color: '#BE123C', mark: 'hermesagent' },
  pi: { label: 'Pi', color: '#000000', mark: 'pi' },
  'claude-agent-teams': { label: 'Claude Agent Teams', color: '#B96343' },
  'openclaw': { label: 'OpenClaw', color: '#BD383C', mark: 'openclaw' },
  'openclaude': { label: 'OpenClaude', color: '#9C5845' },
  'ante': { label: 'Ante', color: '#396D5F' },
  'trae': { label: 'Trae', color: '#148641', mark: 'trae' },
  'reasonix': { label: 'Reasonix', color: '#445AC8' },
  'autohand': { label: 'Autohand', color: '#765EB6' },
  'minimax-code': { label: 'MiniMax Code', color: '#A83C66', mark: 'minimax' },
  'aider': { label: 'Aider', color: '#477D27' },
  'goose': { label: 'Goose', color: '#44494A', mark: 'goose' },
  'amp': { label: 'Amp', color: '#B4402C', mark: 'amp' },
  'kilo': { label: 'Kilocode', color: '#666020', mark: 'kilocode' },
  'crush': { label: 'Charm', color: '#963575' },
  'aug': { label: 'Auggie', color: '#226D69' },
  'cline': { label: 'Cline', color: '#244B67', mark: 'cline' },
  'codebuff': { label: 'Codebuff', color: '#78442A' },
  'freebuff': { label: 'Freebuff', color: '#5D3E7D' },
  'command-code': { label: 'Command Code', color: '#494665', mark: 'commandcode' },
  'continue': { label: 'Continue', color: '#344DA3' },
  'mistral-vibe': { label: 'Mistral Vibe', color: '#AB441D', mark: 'mistral' },
  'rovo': { label: 'Rovo Dev', color: '#3769AD' },
}

/** Spellings that name the same CLI as a canonical BRANDS key. */
const ALIASES: Record<string, string> = {
  'claude-code': 'claude', claudecode: 'claude', anthropic: 'claude',
  'openai-codex': 'codex', openai: 'codex',
  'gemini-cli': 'gemini', 'google-gemini': 'gemini',
  agy: 'antigravity', auggie: 'aug', vibe: 'mistral-vibe', cn: 'continue', qodercli: 'qoder',
  'google-antigravity': 'antigravity',
  qwen: 'qwen-code', qwencode: 'qwen-code', 'qwen-cli': 'qwen-code',
  'github-copilot': 'copilot', 'copilot-cli': 'copilot', githubcopilot: 'copilot',
  'cursor-agent': 'cursor', 'cursor-cli': 'cursor',
  'kimi-cli': 'kimi', 'kimi-code': 'kimi', moonshot: 'kimi',
  factory: 'droid', 'factory-droid': 'droid',
  'grok-cli': 'grok', xai: 'grok',
  qodercn: 'qoder-cn', 'qoder-cli': 'qoder',
  mimo: 'mimo-code', mimocode: 'mimo-code',
  prime: 'prime-agent', primeagent: 'prime-agent',
  'z-code': 'zcode', 'kiro-cli': 'kiro', 'devin-cli': 'devin',
}

/** Lowercases, trims and folds '_' / whitespace to '-', then resolves aliases. */
export function normalizeAgent(agent: string): string {
  const key = agent.trim().toLowerCase().replace(/[\s_]+/g, '-')
  return Object.hasOwn(ALIASES, key) ? ALIASES[key]! : key
}

/** An empty path is drawn as a text initial, including for future agent IDs. */
export function agentBrandIcon(agent: string): AgentBrandIcon {
  const key = normalizeAgent(agent)
  const brand = Object.hasOwn(BRANDS, key) ? BRANDS[key] : undefined
  if (!brand) return { svg: '', color: '#64748B', label: agent.trim() || 'Agent', official: false }
  return { svg: brand.mark ? MARKS[brand.mark] : drawnMarks[key]!, color: brand.color, label: brand.label, official: !!brand.mark }
}
