// The panel's whole stylesheet. Colours come from Orca's theme variables so light and
// dark both work; every timestamp and badge is nowrap + flex-shrink:0 so a narrow
// sidebar never stacks characters vertically.
import { PODPOST_SKY, PODPOST_NIGHT_INK } from './brand'

export const STYLES = `
:root {
  --bg: var(--orca-background, #ffffff);
  --fg: var(--orca-foreground, #18181b);
  --card: var(--orca-card, #ffffff);
  --popover: var(--orca-popover, #ffffff);
  --popover-fg: var(--orca-popover-foreground, #18181b);
  --muted: var(--orca-muted, color-mix(in srgb, var(--muted-fg) 10%, var(--bg)));
  --muted-fg: var(--orca-muted-foreground, #71717a);
  --accent: var(--orca-accent, #f4f4f5);
  --accent-fg: var(--orca-accent-foreground, #18181b);
  --primary: #123A4D;
  --fin: #FFC94A;
  --primary-fg: #fff;
  --border: var(--orca-border, #e4e4e7);
  --input: var(--orca-input, #d4d4d8);
  --ring: var(--primary);
  --danger: var(--orca-destructive, #dc2626);
  --radius: var(--orca-radius, 10px);
  --tint: color-mix(in srgb, var(--primary) 10%, transparent);
  --tint-strong: color-mix(in srgb, var(--primary) 18%, transparent);
  /* Drop feedback uses Orca's own unread/locate blue: --primary is near-black in light
     themes and near-white in dark ones, which reads as a selection, not a target. */
  --target: #3b82f6;
  --target-soft: color-mix(in srgb, var(--target) 12%, transparent);
  --target-ring: color-mix(in srgb, var(--target) 35%, transparent);
}
:root[data-theme="dark"] {
  --bg: #0f1115;
  --fg: #f4f4f5;
  --card: #161920;
  --popover: #1b1f27;
  --popover-fg: #f4f4f5;
  --muted: #1e222b;
  --muted-fg: #a1a1aa;
  --accent: #272c38;
  --accent-fg: #fafafa;
  --primary: #38bdf8;
  --primary-fg: #0b1620;
  --border: #2a2f3a;
  --input: #3a404f;
  --danger: #f87171;
}
@media (prefers-color-scheme: dark) {
  :root[data-podpost-theme="auto"] {
    --bg: #0f1115;
    --fg: #f4f4f5;
    --card: #161920;
    --popover: #1b1f27;
    --popover-fg: #f4f4f5;
    --muted: #1e222b;
    --muted-fg: #a1a1aa;
    --accent: #272c38;
    --accent-fg: #fafafa;
    --primary: #38bdf8;
    --primary-fg: #0b1620;
    --border: #2a2f3a;
    --input: #3a404f;
    --danger: #f87171;
  }
}
* { box-sizing: border-box; }
html, body { height: 100%; }
body {
  margin: 0;
  overflow: hidden;
  background: var(--bg);
  color: var(--fg);
  font: 13px/1.5 var(--orca-font-sans, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif);
  -webkit-font-smoothing: antialiased;
}
button, input, textarea, select { font: inherit; color: inherit; }
button { cursor: pointer; }
button:disabled { cursor: default; }
[hidden] { display: none !important; }
h1, h2, h3, h4, h5 { margin: 0; font-weight: 600; }
p { margin: 0; }
::-webkit-scrollbar { width: 8px; height: 8px; }
::-webkit-scrollbar-thumb { background: color-mix(in srgb, var(--muted-fg) 30%, transparent); border-radius: 8px; }
::-webkit-scrollbar-track { background: transparent; }
.nowrap { white-space: nowrap; flex-shrink: 0; }
.desk { height: 100dvh; display: flex; flex-direction: column; min-height: 0; }

/* ---- top bar ---- */
.top {
  height: 44px; flex: 0 0 auto; display: flex; align-items: center; justify-content: space-between;
  gap: 8px; padding: 0 12px; border-bottom: 1px solid var(--border); background: var(--bg);
}
.brand { display: flex; align-items: center; gap: 7px; font-size: 14.5px; font-weight: 700; letter-spacing: -.2px; white-space: nowrap; }
.podpost-mark { display: block; flex: none; }
.conn {
  display: inline-flex; align-items: center; gap: 5px; height: 23px; padding: 0 8px; border: 1px solid color-mix(in srgb, var(--border) 75%, transparent);
  border-radius: 999px; background: var(--tint); color: var(--muted-fg); font-size: 11px; white-space: nowrap; flex-shrink: 0;
}
.conn:hover { background: var(--accent); color: var(--accent-fg); }
.dot { width: 6px; height: 6px; border-radius: 50%; background: var(--muted-fg); flex-shrink: 0; }
.dot.ok { background: #22c55e; }
.dot.warn { background: #eab308; }
.dot.off { background: var(--muted-fg); }
.conn-actions { display: flex; gap: 6px; align-items: center; }

/* ---- alert ---- */
.alert {
  flex: 0 0 auto; margin: 7px 10px 0; padding: 6px 8px 6px 10px; display: flex; align-items: center; gap: 8px;
  border: 1px solid var(--tint-strong); border-radius: 10px; background: var(--tint); font-size: 12px;
}
.alert .grow { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.alert button { height: 22px; font-size: 11.5px; }
.credential-banner { align-items: center; }
.credential-banner button { flex: none; white-space: nowrap; }
.credential-copy { flex: 1; min-width: 0; overflow-wrap: anywhere; }
.credential-copy small { display: block; color: var(--muted-fg); font-size: 10.5px; }

/* ---- tabs ---- */
.tabs { flex: 0 0 auto; display: grid; grid-auto-flow: column; grid-auto-columns: minmax(0, 1fr); border-bottom: 1px solid var(--border); padding: 0 6px; }
.tab {
  position: relative; height: 37px; border: 0; background: transparent; color: var(--muted-fg);
  display: inline-flex; align-items: center; justify-content: center; gap: 5px; font-size: 12.5px; white-space: nowrap;
  min-width: 0; overflow: hidden; padding-inline: 2px;
}
.tab:hover { color: var(--fg); }
.tab.active { color: var(--fg); font-weight: 600; }
.tab.active::after { content: ""; position: absolute; left: 8px; right: 8px; bottom: -1px; height: 2px; border-radius: 2px; background: var(--primary); }
.tab-count {
  min-width: 16px; height: 16px; padding: 0 5px; border-radius: 999px; background: var(--muted);
  color: var(--muted-fg); font-size: 10px; font-weight: 600; display: inline-flex; align-items: center; justify-content: center;
  flex-shrink: 0; white-space: nowrap;
}
.tab-count.on { background: var(--primary); color: var(--primary-fg); }

/* ---- layout ---- */
.view { flex: 1 1 auto; min-width: 0; min-height: 0; display: flex; flex-direction: column; }
.screen { flex: 1 1 auto; min-width: 0; min-height: 0; display: flex; flex-direction: column; }
.scroll { flex: 1 1 auto; min-height: 0; overflow-y: auto; overflow-x: hidden; }
.pad { padding: 12px; display: flex; flex-direction: column; gap: 12px; min-width: 0; }
.row { display: flex; align-items: center; gap: 8px; }
.row.between { justify-content: space-between; }
.row.wrap { flex-wrap: wrap; }
.grow { flex: 1 1 auto; min-width: 0; }
.muted { color: var(--muted-fg); }
.small { font-size: 11.5px; }
.tiny { font-size: 10.5px; }
.section-title { font-size: 11px; font-weight: 600; letter-spacing: .3px; color: var(--muted-fg); text-transform: uppercase; }
.truncate { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
.clamp2 { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }

/* ---- buttons ---- */
.btn {
  display: inline-flex; align-items: center; justify-content: center; gap: 5px; height: 28px; padding: 0 10px;
  border: 1px solid var(--border); border-radius: 8px; background: var(--card); color: var(--fg); font-size: 12px;
  white-space: nowrap; flex-shrink: 0; transition: background 90ms ease, border-color 90ms ease;
}
.btn:hover:not(:disabled) { background: var(--accent); color: var(--accent-fg); }
.btn.primary { background: var(--primary); border-color: transparent; color: var(--primary-fg); }
.btn.primary:hover:not(:disabled) { filter: brightness(1.06); background: var(--primary); }
.btn.ghost { background: transparent; border-color: transparent; color: var(--muted-fg); }
.btn.ghost:hover:not(:disabled) { color: var(--fg); background: var(--accent); }
.btn.danger { color: var(--danger); border-color: color-mix(in srgb, var(--danger) 35%, var(--border)); background: transparent; }
.btn.danger:hover:not(:disabled) { background: color-mix(in srgb, var(--danger) 10%, transparent); }
.btn:disabled { opacity: .45; }
.btn.sm { height: 24px; padding: 0 8px; font-size: 11.5px; border-radius: 7px; }
.icon-btn {
  width: 28px; height: 28px; padding: 0; display: inline-flex; align-items: center; justify-content: center;
  border: 0; border-radius: 8px; background: transparent; color: var(--muted-fg); flex-shrink: 0;
}
.icon-btn:hover { background: var(--accent); color: var(--accent-fg); }

/* ---- inputs ---- */
.input, .textarea, .select {
  width: 100%; border: 1px solid var(--input); border-radius: 8px; background: var(--card); color: var(--fg);
  outline: none; padding: 0 9px; height: 30px; transition: box-shadow 100ms ease, border-color 100ms ease;
}
.input:focus, .textarea:focus, .select:focus { border-color: var(--primary); box-shadow: 0 0 0 3px color-mix(in srgb, var(--ring) 55%, transparent); }
.input[aria-invalid="true"] { border-color: var(--danger); }
.textarea { height: auto; min-height: 68px; padding: 7px 9px; resize: vertical; line-height: 1.5; }
.field { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.field > label { font-size: 11.5px; color: var(--muted-fg); }
.field .hint { font-size: 11px; color: var(--muted-fg); }
.search {
  display: flex; align-items: center; gap: 6px; height: 30px; padding: 0 9px; border-radius: 8px;
  background: var(--muted); color: var(--muted-fg); border: 1px solid transparent;
}
.search:focus-within { border-color: var(--primary); background: var(--card); box-shadow: 0 0 0 3px color-mix(in srgb, var(--ring) 45%, transparent); }
.search input { flex: 1; min-width: 0; border: 0; outline: none; background: transparent; color: var(--fg); height: 100%; font-size: 12px; }
.search input::placeholder { color: var(--muted-fg); }
.check { display: flex; align-items: center; gap: 8px; font-size: 12px; cursor: pointer; }
.check input { accent-color: var(--primary); width: 15px; height: 15px; }

/* ---- peers ---- */
.list-top { flex: 0 0 auto; padding: 11px 12px 8px; display: flex; flex-direction: column; gap: 9px; }
.list-title { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.list-title h2 { font-size: 15px; }
.peers { padding: 2px 6px 14px; display: flex; flex-direction: column; gap: 1px; }
.peer {
  width: 100%; display: grid; grid-template-columns: 38px minmax(0, 1fr) auto; gap: 10px; align-items: center;
  padding: 7px 8px; border: 0; border-radius: 10px; background: transparent; color: inherit; text-align: left;
}
.peer:hover { background: var(--accent); }
.peer.unread { background: color-mix(in srgb, var(--primary) 6%, transparent); }
.peer.unread:hover { background: var(--accent); }
.peer-main { min-width: 0; display: flex; flex-direction: column; gap: 1px; }
.peer-name { font-size: 12.5px; font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.peer.unread .peer-name { font-weight: 650; }
.peer-preview { font-size: 11.5px; color: var(--muted-fg); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.peer-side { display: flex; flex-direction: column; align-items: flex-end; justify-content: center; gap: 4px; min-width: 34px; }
.peer-side time { font-size: 10.5px; color: var(--muted-fg); white-space: nowrap; flex-shrink: 0; }
.peer-side .spacer { height: 16px; }

.avatar { width: 35px; height: 35px; border-radius: 50%; overflow: hidden; flex-shrink: 0; display: inline-flex; align-items: center; justify-content: center; background: var(--muted); }
.avatar img { width: 100%; height: 100%; object-fit: cover; display: block; }
.avatar.sm { width: 26px; height: 26px; }
.avatar.xs { width: 22px; height: 22px; }
.avatar-fallback { color: #fff; font-weight: 600; letter-spacing: .3px; }
.avatar.sm.avatar-fallback { font-size: 11px; }
.avatar.xs.avatar-fallback { font-size: 10px; }

.badge {
  min-width: 17px; height: 17px; padding: 0 5px; border-radius: 999px; background: var(--primary); color: var(--primary-fg);
  font-size: 10px; font-weight: 650; display: inline-flex; align-items: center; justify-content: center;
  flex-shrink: 0; white-space: nowrap;
}
.chip {
  display: inline-flex; align-items: center; gap: 4px; height: 19px; padding: 0 7px; border-radius: 999px;
  background: var(--muted); color: var(--muted-fg); font-size: 10.5px; white-space: nowrap; flex-shrink: 0;
}
.chip.primary { background: var(--primary); color: var(--primary-fg); }
.chip.card-type { background: var(--tint); color: var(--fg); font-weight: 600; }
.chip.outline { background: transparent; border: 1px solid var(--border); }
.chip.danger { background: var(--danger); color: #fff; }

/* ---- thread ---- */
.thread { flex: 1 1 auto; min-height: 0; display: flex; flex-direction: column; }
.chat-screen {
  --chat-bg: color-mix(in srgb, var(--primary) 3%, var(--bg));
  --bubble-in: color-mix(in srgb, var(--muted) 36%, var(--card));
  --bubble-out: #17465c;
  --bubble-out-fg: #f6fbff;
}
.thread-top { flex: 0 0 auto; display: flex; align-items: center; gap: 7px; min-height: 45px; padding: 6px 9px; border-bottom: 1px solid var(--border); }
.thread-top > .icon-btn { flex: none; width: 27px; height: 27px; border-radius: 8px; }
.thread-title { min-width: 0; display: flex; flex-direction: column; line-height: 1.25; }
.thread-title strong { font-size: 12.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.thread-title span { font-size: 10.5px; color: var(--muted-fg); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.chat-log { flex: 1 1 auto; min-height: 0; overflow-y: auto; overflow-x: hidden;
  padding: 8px 10px 12px; display: flex; flex-direction: column; background: var(--chat-bg); overflow-anchor: none; }
.chat-log > * { flex-shrink: 0; }
.message-time { align-self: center; margin: 8px 0 2px; color: var(--muted-fg); font-size: 10.5px; }
.message-time time { display: block; padding: 2px 8px; border-radius: 999px; background: var(--muted); }
.msg { display: flex; gap: 7px; align-items: flex-start; max-width: 100%; min-width: 0; margin-top: 10px; overflow-wrap: anywhere; }
.msg-continuation { margin-top: 4px; }
.msg.mine { justify-content: flex-end; }
.msg-gutter { flex: 0 0 26px; }
.msg-body { display: flex; flex-direction: column; gap: 3px; min-width: 0; max-width: 82%; align-items: flex-start; }
.msg.mine .msg-body { align-items: flex-end; }
.msg-meta { display: flex; gap: 5px; align-items: center; max-width: 100%; padding-inline: 2px; white-space: nowrap; }
.msg-author, .msg-owner { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.msg-author { font-size: 11.5px; font-weight: 650; }
.msg-owner { color: var(--muted-fg); font-size: 10px; }
.msg-agent { flex: none; padding: 0 4px; border-radius: 4px; background: var(--tint); color: var(--primary); font-size: 9px; font-weight: 650; }
.msg-meta > .bot-avatar.agent-icon { width: 18px; height: 18px; border-radius: 5px; }
.msg-meta > .bot-avatar svg { width: 12px; height: 12px; }
.bubble { max-width: 100%; padding: 8px 11px; border: 1px solid var(--border); border-radius: 13px;
  background: var(--bubble-in); color: var(--fg); font-size: 12.5px; line-height: 1.5; white-space: pre-wrap; overflow-wrap: anywhere; }
.msg-start:not(.mine) .bubble { border-top-left-radius: 4px; }
.msg-start.mine .bubble { border-top-right-radius: 4px; }
.bot-msg:not(.mine) .bubble { background: color-mix(in srgb, var(--primary) 7%, var(--card)); border-inline-start-color: color-mix(in srgb, var(--primary) 40%, var(--border)); }
.msg.mine .bubble { color: var(--bubble-out-fg); background: var(--bubble-out); border-color: transparent; }
.bubble a { color: inherit; text-decoration: underline; text-underline-offset: 2px; }
.bubble .copy-room-url { display: inline-flex; width: 20px; height: 19px; margin-inline-start: 1px; vertical-align: middle; color: inherit; }
.msg.mine .bubble .copy-room-url:hover { background: #ffffff24; }
.message-mention { padding: 1px 4px; border-radius: 5px; background: var(--tint-strong); color: var(--primary);
  font-weight: 620; box-decoration-break: clone; -webkit-box-decoration-break: clone; }
.msg.mine .bubble .message-mention { color: inherit; background: #ffffff24; }
.message-quote { display: flex; flex-direction: column; gap: 1px; min-width: 0; max-width: 100%; margin-bottom: 6px;
  padding: 4px 7px; border-inline-start: 2px solid var(--primary); border-radius: 5px;
  background: var(--tint); font-size: 10.5px; line-height: 1.35; white-space: normal; }
.message-quote > span:first-child { font-weight: 650; }
.quote-preview { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden; }
.msg.mine .bubble .message-quote { border-color: #ffffff8c; background: #ffffff18; }
.msg-card .msg-body { width: 100%; max-width: min(calc(100% - 33px), 380px); }
.msg-card.mine .msg-body { max-width: min(92%, 380px); }
.msg .card { max-width: 100%; padding: 9px 10px; box-shadow: 0 2px 6px #0000000b; }
.msg .card-head { align-items: flex-start; }
.msg .card-actions { flex-wrap: wrap; }
.msg .attachment-file { max-width: 100%; padding: 5px 7px; border: 1px solid var(--border); border-radius: 8px; background: var(--card); }
.receipt { font-size: 10px; color: var(--muted-fg); padding: 0 3px; white-space: nowrap; }
.system-line { align-self: center; max-width: 92%; margin-top: 8px; text-align: center; font-size: 10.5px; color: var(--muted-fg);
  background: var(--muted); border-radius: 9px; padding: 3px 9px; overflow-wrap: anywhere; }
.more-row { display: flex; justify-content: center; padding: 4px 0 6px; }

.peer-card-status {
  display: flex; align-items: center; gap: 5px; align-self: flex-end;
  max-width: 100%; padding: 4px 7px; border: 1px solid var(--border); border-radius: 8px;
  color: var(--muted-fg); font-size: 11px; overflow-wrap: anywhere;
}
.peer-card-status > span:nth-child(2) { flex: 1 1 auto; min-width: 0; }
.peer-card-status .avatar { width: 17px; height: 17px; }
.peer-card-status .agent-icon svg { width: 13px; height: 13px; }
/* ---- cards ---- */
.card {
  border: 1px solid var(--border); border-radius: 12px; background: var(--card); color: var(--card-fg, var(--fg));
  padding: 9px 10px; width: 100%; max-width: 320px; box-shadow: 0 1px 2px rgb(0 0 0 / .05);
}
.card.pending-card { border-left: 3px solid var(--fin); }
.card-head { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
.card-head .chips { display: flex; flex-wrap: wrap; gap: 4px; align-items: center; min-width: 0; }
[data-drag-handle] {
  display: inline-grid; place-items: center; flex-shrink: 0; width: 24px; height: 24px; border-radius: 5px;
  color: var(--muted-fg); cursor: grab; touch-action: none; user-select: none;
}
[data-drag-handle]:hover, [data-drag-handle]:active { background: var(--tint-strong); color: var(--primary); }
[data-drag-handle]:active { cursor: grabbing; }
.card h3 { font-size: 12.5px; line-height: 1.4; margin: 5px 0 3px; word-break: break-word; }
.card .md { font-size: 12px; line-height: 1.5; color: var(--fg); max-height: 220px; overflow: auto; }
.md p { margin: 0; }
.md p.gap { height: 5px; }
.md h4, .md h5, .md h6 { margin: 6px 0 2px; font-size: 12.5px; }
.md ul, .md ol { margin: 2px 0; padding-left: 18px; }
.md code { background: var(--muted); border-radius: 4px; padding: 0 3px; font-family: var(--orca-font-mono, monospace); font-size: 11px; }
.md blockquote { margin: 2px 0; padding-left: 8px; border-left: 2px solid var(--border); color: var(--muted-fg); }
.md a { color: var(--primary); text-decoration: none; }
.md a:hover { text-decoration: underline; }
.md hr { border: 0; border-top: 1px solid var(--border); margin: 6px 0; }
.tags { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 6px; }
.tag { font-size: 10px; color: var(--muted-fg); background: var(--muted); border-radius: 5px; padding: 1px 5px; white-space: nowrap; }
.room-archive { flex: 1 1 100%; min-width: 0; display: grid; gap: 5px; padding-top: 6px; border-top: 1px solid var(--border); overflow-wrap: anywhere; }
.room-archive .select { width: 100%; min-width: 0; }
.dialog.room-archive { flex: 0 1 auto; }
.thread-archive { display: flex; align-items: center; justify-content: flex-end; flex-wrap: wrap; gap: 2px 6px; padding: 2px 8px; border-bottom: 1px solid var(--border); }
.card-actions { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
.card.is-drag-source { opacity: .4; }

/* ---- composer ---- */
.composer { flex: 0 0 auto; border-top: 1px solid var(--border); padding: 7px 10px 9px; display: flex; flex-direction: column; gap: 5px; background: var(--bg); }
.composer-box { display: flex; align-items: flex-end; gap: 6px; border: 1px solid var(--input); border-radius: 12px; background: var(--card); padding: 5px 5px 5px 9px; box-shadow: 0 2px 5px #0000000b; }
.composer-box:focus-within { border-color: var(--primary); box-shadow: 0 0 0 3px color-mix(in srgb, var(--ring) 45%, transparent); }
.composer textarea { flex: 1 1 auto; min-width: 0; min-height: 30px; max-height: 112px; resize: none; border: 0; outline: none; background: transparent; padding: 5px 0; line-height: 1.45; }
.send { width: 32px; height: 32px; border: 0; border-radius: 9px; background: var(--primary); color: var(--primary-fg); display: inline-flex; align-items: center; justify-content: center; flex-shrink: 0; }
.send:disabled { opacity: .35; }
.composer-actions { display: flex; align-items: center; justify-content: space-between; gap: 6px; min-width: 0; }
.composer-actions .left { display: flex; flex: none; gap: 2px; align-items: center; min-width: 0; }
.composer-actions .left > button { min-height: 27px; }
.composer-hint { font-size: 10.5px; color: var(--muted-fg); line-height: 1.25; text-align: end; }
.composer-reply { display: flex; gap: 6px; align-items: center; }
.composer-reply .message-quote { flex: 1; margin: 0; }
.composer-reply button { flex: none; }

/* ---- callouts, empty, skeleton ---- */
.callout { border: 1px solid var(--border); border-radius: 10px; padding: 8px 10px; background: var(--muted); display: flex; flex-direction: column; gap: 5px; font-size: 11.5px; }
.callout .title { font-weight: 600; display: flex; align-items: center; gap: 6px; }
.callout.warn { border-color: color-mix(in srgb, #eab308 50%, var(--border)); background: color-mix(in srgb, #eab308 9%, transparent); }
.callout.danger { border-color: color-mix(in srgb, var(--danger) 45%, var(--border)); background: color-mix(in srgb, var(--danger) 7%, transparent); }
.callout.accent { border-color: var(--tint-strong); background: var(--tint); }
.empty { margin: auto; padding: 26px 18px; display: flex; flex-direction: column; align-items: center; gap: 7px; text-align: center; color: var(--muted-fg); font-size: 12px; }
.empty .icon-wrap { opacity: .55; }
.skeleton { height: 11px; border-radius: 6px; background: linear-gradient(90deg, var(--muted) 25%, var(--accent) 50%, var(--muted) 75%); background-size: 200% 100%; animation: shimmer 1.3s infinite linear; }
.skeleton.w60 { width: 60%; }
.skeleton.w80 { width: 80%; }
.skeleton.row { height: 34px; border-radius: 9px; width: 100%; }
@keyframes shimmer { from { background-position: 200% 0; } to { background-position: -200% 0; } }
.loading { display: flex; flex-direction: column; gap: 8px; padding: 10px; }

/* ---- drop sheet ---- */
.drop-sheet {
  position: fixed; left: 8px; right: 8px; bottom: 8px; z-index: 50; display: flex; flex-direction: column; gap: 8px;
  padding: 10px; max-height: 64vh; overflow-y: auto; background: var(--popover); color: var(--popover-fg);
  border: 1px solid var(--border); border-radius: 14px; box-shadow: 0 16px 48px rgb(0 0 0 / .28);
}
.drop-sheet[hidden] { display: none; }
.drop-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.drop-head strong { font-size: 12px; white-space: nowrap; flex: none; }
.drop-head .drop-hint { flex: 0 1 auto; min-width: 0; font-size: 10.5px; color: var(--muted-fg); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.drop-group { display: flex; flex-direction: column; gap: 5px; }
.drop-group > span { font-size: 10px; letter-spacing: .3px; color: var(--muted-fg); text-transform: uppercase; }
.drop-chips { display: flex; gap: 6px; overflow-x: auto; padding: 1px 1px 3px; }
/* A mask, not an overlay: the chips stay hit-testable under the fade. */
.drop-chips.can-left { -webkit-mask-image: linear-gradient(to right, transparent 0, #000 18px); mask-image: linear-gradient(to right, transparent 0, #000 18px); }
.drop-chips.can-right { -webkit-mask-image: linear-gradient(to left, transparent 0, #000 18px); mask-image: linear-gradient(to left, transparent 0, #000 18px); }
.drop-chips.can-left.can-right {
  -webkit-mask-image: linear-gradient(to right, transparent 0, #000 18px, #000 calc(100% - 18px), transparent 100%);
  mask-image: linear-gradient(to right, transparent 0, #000 18px, #000 calc(100% - 18px), transparent 100%);
}
.drop-target {
  display: inline-flex; align-items: center; gap: 6px; padding: 5px 9px 5px 5px; border: 1px solid var(--border);
  border-radius: 999px; background: var(--card); color: var(--fg); font-size: 11.5px; white-space: nowrap; flex-shrink: 0;
  transition: background 80ms ease, border-color 80ms ease, transform 80ms ease;
}
.drop-target.drop-over { border-color: var(--target); background: var(--target-soft); box-shadow: 0 0 0 3px var(--target-ring); transform: translateY(-1px); }
.drop-target .avatar.sm { width: 22px; height: 22px; }
.drop-target.disabled { opacity: .55; border-style: dashed; cursor: default; }
.branch { font-family: var(--orca-font-mono, monospace); font-size: 9.5px; padding: 1px 5px; border-radius: 4px; background: var(--muted); color: var(--muted-fg); }
.drop-agents { display: flex; flex-direction: column; gap: 8px; max-height: 260px; overflow-y: auto; padding: 1px 2px 3px; }
.drop-new-row { display: flex; padding-top: 2px; }
.drag-ghost-target {
  position: absolute; bottom: calc(100% + 6px); left: 0; display: flex; align-items: center; gap: 6px; max-width: 250px;
  padding: 3px 8px 3px 3px; border-radius: 999px; background: var(--popover); color: var(--popover-fg);
  border: 1px solid var(--border); box-shadow: 0 4px 14px rgb(0 0 0 / .22); font-size: 10.5px;
}
.drag-ghost-icon { width: 18px; height: 18px; display: inline-flex; align-items: center; justify-content: center; flex-shrink: 0; }
.drag-ghost-icon .agent-icon { width: 18px; height: 18px; }
.drag-ghost-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 220px; }
.messages.drop-over { outline: 2px dashed var(--target); outline-offset: -6px; background: color-mix(in srgb, var(--target) 5%, transparent); }
.chat-drop-hint {
  position: sticky; top: 0; z-index: 2; display: none; align-self: center; align-items: center; justify-content: center; gap: 5px;
  margin: 0 auto 4px; padding: 5px 10px; border-radius: 999px; background: var(--target); color: #fff;
  font-size: 11px; box-shadow: 0 4px 14px rgb(0 0 0 / .18); pointer-events: none;
}
.messages.drop-over .chat-drop-hint { display: inline-flex; }
.drop-zone {
  display: flex; align-items: center; justify-content: center; gap: 6px; min-height: 38px; padding: 8px;
  border: 1px dashed var(--input); border-radius: 10px; color: var(--muted-fg); font-size: 11.5px; background: transparent;
  flex-shrink: 0; white-space: nowrap;
}
.drop-zone.drop-over { border-color: var(--primary); color: var(--fg); background: var(--tint); }
.list-zone { margin: 6px 8px 12px; }

/* ---- ghost ---- */
.drag-ghost {
  position: fixed; top: 0; left: 0; z-index: 100; pointer-events: none; opacity: .95; margin: 0 !important;
  box-shadow: 0 18px 44px rgb(0 0 0 / .32); will-change: transform; background: var(--card); border-radius: 12px;
}
/* A compact ghost: the card's head and title only, so it never covers the list. */
.drag-ghost .md, .drag-ghost .tags, .drag-ghost .card-actions { display: none; }
.drag-ghost h3 { margin-bottom: 0; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.drag-ghost button { display: none; }
.drag-ghost [data-drag-handle] { display: none; }
body.dragging-card, body.dragging-card * { cursor: grabbing !important; user-select: none; }

/* ---- drag: edge auto-scroll and hold-to-go-back ---- */
.scroll-hint {
  position: fixed; z-index: 55; display: none; pointer-events: none;
  flex-direction: column; align-items: center; justify-content: center; gap: 1px;
  font-size: 10px; color: var(--target); letter-spacing: .2px; text-align: center;
}
.scroll-hint.on { display: flex; }
.scroll-hint.top { border-radius: 10px 10px 0 0; background: linear-gradient(to bottom, color-mix(in srgb, var(--popover) 96%, transparent), transparent); }
.scroll-hint.bottom { border-radius: 0 0 10px 10px; background: linear-gradient(to top, color-mix(in srgb, var(--popover) 96%, transparent), transparent); }
.scroll-hint.left { border-radius: 10px 0 0 10px; background: linear-gradient(to right, color-mix(in srgb, var(--popover) 96%, transparent), transparent); }
.scroll-hint.right { border-radius: 0 10px 10px 0; background: linear-gradient(to left, color-mix(in srgb, var(--popover) 96%, transparent), transparent); }
.scroll-hint-arrow { font-size: 14px; line-height: 1; animation: hint-nudge .9s ease-in-out infinite; }
.scroll-hint.left .scroll-hint-arrow, .scroll-hint.right .scroll-hint-arrow { font-size: 20px; font-weight: 600; animation-name: hint-nudge-x; }
.scroll-hint.top .scroll-hint-arrow { animation-name: hint-nudge-up; }
@keyframes hint-nudge { 0%, 100% { transform: translateY(-1px); } 50% { transform: translateY(2px); } }
@keyframes hint-nudge-up { 0%, 100% { transform: translateY(1px); } 50% { transform: translateY(-2px); } }
@keyframes hint-nudge-x { 0%, 100% { transform: translateX(-1px); } 50% { transform: translateX(2px); } }
[data-drop='nav:back'] { position: relative; }
[data-drop='nav:back'].drop-over { color: var(--target); background: var(--target-soft); box-shadow: inset 0 0 0 1px var(--target-ring); }
.nav-hold-ring {
  position: absolute; inset: -3px; border-radius: 10px; pointer-events: none;
  background: conic-gradient(var(--target) calc(var(--hold, 0) * 1turn), var(--target-ring) 0);
  -webkit-mask: radial-gradient(farthest-side, transparent calc(100% - 2.5px), #000 calc(100% - 1px));
  mask: radial-gradient(farthest-side, transparent calc(100% - 2.5px), #000 calc(100% - 1px));
}

/* ---- toast, dialog ---- */
.toast {
  position: fixed; left: 50%; bottom: 14px; transform: translateX(-50%); z-index: 60; max-width: 92%;
  padding: 7px 12px; border-radius: 9px; background: var(--popover); color: var(--popover-fg);
  border: 1px solid var(--border); box-shadow: 0 8px 28px rgb(0 0 0 / .22); font-size: 11.5px; text-align: center;
}
.toast.error { border-color: color-mix(in srgb, var(--danger) 55%, var(--border)); color: var(--danger); }
.modal { position: fixed; inset: 0; z-index: 70; background: rgb(0 0 0 / .34); display: flex; align-items: center; justify-content: center; padding: 16px; }
.dialog { max-height: calc(100dvh - 24px); overflow-y: auto; width: 100%; max-width: 320px; background: var(--popover); color: var(--popover-fg); border: 1px solid var(--border); border-radius: 14px; padding: 14px; display: flex; flex-direction: column; gap: 9px; box-shadow: 0 24px 64px rgb(0 0 0 / .35); }
.dialog h3 { font-size: 13px; }
.dialog p { white-space: pre-line; font-size: 12px; color: var(--muted-fg); line-height: 1.5; word-break: break-word; }
.dialog .dialog-note { font-size: 10.5px; color: var(--muted-fg); opacity: .85; }
.dialog .actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 7px; margin-top: 2px; }

/* ---- kb ---- */
.bank { width: 100%; display: grid; grid-template-columns: 26px minmax(0, 1fr) auto; gap: 9px; align-items: center; padding: 8px; border: 0; border-radius: 10px; background: transparent; color: inherit; text-align: left; }
.bank:hover { background: var(--accent); }
.bank-icon { width: 26px; height: 26px; border-radius: 7px; background: var(--muted); display: inline-flex; align-items: center; justify-content: center; color: var(--muted-fg); }
.bank-name { font-size: 12.5px; font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.bank-desc { font-size: 11px; color: var(--muted-fg); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.doc { width: 100%; display: flex; flex-direction: column; gap: 3px; padding: 9px; border: 0; border-radius: 10px; background: transparent; color: inherit; text-align: left; }
.doc:hover { background: var(--accent); }
.doc-title { font-size: 12.5px; font-weight: 500; line-height: 1.4; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.doc-snippet { font-size: 11px; color: var(--muted-fg); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.doc-meta { display: flex; align-items: center; gap: 5px; min-width: 0; }
.doc-meta time { font-size: 10.5px; color: var(--muted-fg); white-space: nowrap; flex-shrink: 0; }
.tag-row { display: flex; gap: 5px; overflow-x: auto; padding: 1px 0 4px; }
.tag-chip { height: 22px; padding: 0 8px; border-radius: 999px; border: 1px solid var(--border); background: transparent; color: var(--muted-fg); font-size: 11px; white-space: nowrap; flex-shrink: 0; }
.tag-chip.on { background: var(--primary); color: var(--primary-fg); border-color: transparent; }
.pager { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 8px 0 4px; }

/* ---- settings / assign ---- */
.settings-title { padding: 10px 12px 4px; flex: none; display: flex; align-items: center; justify-content: space-between; gap: 6px; }
.locale-picker { display: inline-flex; align-items: center; gap: 6px; color: var(--muted-fg); font-size: 11px; }
.locale-select { width: auto; height: 24px; font-size: 11px; }
.mcp-tool-count { align-self: start; }
.welcome-language { display: flex; justify-content: flex-end; margin-bottom: 6px; }
:lang(en) .tab { font-size: 11.5px; gap: 2px; }
:lang(en) .tabs:has([data-focus-key="tab:kb"]) { grid-template-columns: 1.16fr .96fr 1.04fr .84fr; }
:lang(en) .settings-facts > div { grid-template-columns: minmax(66px, 37%) minmax(0, 1fr); }
.settings-title h2 { font-size: 18px; color: var(--primary); }
.settings { padding: 6px 12px 12px; display: flex; flex-direction: column; gap: 8px; overflow-wrap: anywhere; }
.settings > * { flex: none; min-width: 0; }
.settings-card { display: flex; flex-direction: column; gap: 8px; padding: 10px;
  border: 1px solid var(--border); border-radius: 12px; background: var(--card); min-width: 0; }
.settings-card h3 { color: var(--primary); font-size: 12px; font-weight: 700; }
.settings-notices:empty { display: none; }
.settings .inline-notice { margin: 0; }
.settings-notices { display: grid; gap: 4px; }
.settings-alert { display: flex; align-items: center; gap: 6px; min-height: 27px; }
.settings-alert svg { flex: none; }
.settings-alert .btn { flex: none; }
.settings-account-row { display: flex; align-items: center; gap: 7px; }
.settings-account-row > .avatar { flex: none; }
.settings-account-info strong { display: block; font-size: 13px; line-height: 1.2; }
.settings-account-actions { display: flex; align-items: center; gap: 2px; flex: none; }
.settings-account-actions .btn { padding-inline: 5px; }
.settings-connection { color: var(--muted-fg); font-size: 10.5px; display: flex; align-items: center; gap: 4px; }
.settings-endpoint { display: flex; flex-wrap: wrap; align-items: center; gap: 5px 7px; }
.settings-server { min-width: 0; color: var(--muted-fg); overflow-wrap: anywhere; }
.credentials-form { display: grid; gap: 8px; min-width: 0; padding-top: 9px; border-top: 1px solid var(--border); }
.connection-modes { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 6px; }
.connection-mode { display: grid; align-content: center; gap: 2px; min-height: 47px; min-width: 0; padding: 6px 8px;
  border: 1px solid var(--border); border-radius: 8px; background: var(--card); text-align: left; font-size: 12px; }
.connection-mode small { color: var(--muted-fg); font-size: 10.5px; }
.connection-mode[aria-pressed=true] { border-color: var(--primary); background: var(--tint); color: var(--primary); }
.connection-login-modes .connection-mode { min-height: 29px; text-align: center; }
.connection-actions { display: flex; flex-wrap: wrap; gap: 6px; }
.connection-actions .primary { flex: 1; min-width: max-content; }
.connection-result { min-width: 0; overflow-wrap: anywhere; }
.hindsight-settings .hindsight-toggle { min-height: 28px; padding: 0; border-radius: 6px; }
.hindsight-toggle strong { color: var(--primary); }
.hindsight-settings .hint:empty { display: none; }
.hindsight-disconnect { align-self: start; justify-self: start; }
.settings.welcome-settings { padding: 14px 10px; background: var(--tint); }
.welcome-card { padding: 12px; }
.welcome-card h2 { color: var(--primary); font-size: 17px; }
.welcome-card header .hint { margin-top: 3px; }
.settings .hint { color: var(--muted-fg); font-size: 11px; }
.settings-logout { border-top: 1px solid var(--border); padding-top: 6px; }
.settings-preferences, .settings-access { gap: 0; }
.settings-preferences h3, .settings-access h3 { margin-bottom: 4px; }
.settings-pref + .settings-pref, .settings-link + .settings-link { border-top: 1px solid var(--border); }
.settings-pref label, .settings-link { display: flex; justify-content: space-between; align-items: center; gap: 9px;
  min-width: 0; min-height: 43px; padding: 5px 0; }
.settings-pref label { cursor: pointer; }
.settings-pref strong, .settings-link strong { display: block; font-size: 12px; font-weight: 650; }
.settings-pref small, .settings-link small { display: block; font-size: 10.5px; color: var(--muted-fg); line-height: 1.35; }
.settings-switch { appearance: none; flex: none; position: relative; margin: 0;
  width: 29px; height: 17px; padding: 0; border: 1px solid var(--border); border-radius: 12px;
  background: var(--muted); cursor: pointer; }
.settings-switch::before { content: ''; position: absolute; top: 2px; left: 2px;
  width: 11px; height: 11px; border-radius: 50%; background: var(--muted-fg); }
.settings-switch:checked { background: #123a4d; border-color: var(--primary); }
.settings-switch:checked::before { left: auto; right: 2px; background: #fff; }
.settings-switch:disabled { opacity: .55; cursor: default; }
.settings-link { border: 0; background: transparent; text-align: start; color: var(--fg); }
.settings-link:hover { background: var(--tint); }
.settings-glyph { width: 26px; height: 26px; display: grid; place-items: center; flex: none; border-radius: 7px;
  background: var(--tint); color: var(--primary); }
.settings-link > svg { flex: none; color: var(--muted-fg); }
.settings-footer { color: var(--muted-fg); padding: 2px 0; text-align: center; font-size: 10.5px; }
.settings-subhead h2 { font-size: 14px; min-width: 0; }
.settings-detail { padding-top: 10px; }
.settings-facts { display: grid; gap: 6px; margin: 0; }
.settings-facts > div { display: grid; grid-template-columns: 66px minmax(0, 1fr); align-items: baseline; gap: 8px; }
.settings-facts dt { color: var(--muted-fg); font-size: 11px; }
.settings-facts dd { margin: 0; min-width: 0; }
.settings-diagnostic { padding: 6px 8px; border: 1px solid var(--border); border-radius: 8px; min-width: 0; font-size: 11.5px; }
.settings-diagnostic summary { cursor: pointer; }
.settings-diagnostic pre { margin-block: 4px 0; white-space: pre-wrap; overflow-wrap: anywhere; }
.settings-detail select { min-width: 0; max-width: 100%; }
.env-sample {
  margin: 0; padding: 8px 9px; border: 1px solid var(--border); border-radius: 9px;
  background: var(--bg); color: var(--fg); font-family: var(--orca-font-mono, monospace);
  font-size: 11px; line-height: 1.55; white-space: pre; overflow-x: auto; user-select: text;
  min-width: 0; max-width: 100%; overflow-wrap: normal;
}
.mcp-settings, .mcp-remotes, .mcp-remote, .mcp-remote-actions, .mcp-authorization, .mcp-bot-group { display: grid; gap: 7px; min-width: 0; }
.mcp-status-tools { display: flex; justify-content: flex-end; }
.mcp-switch-row, .mcp-entry-line { display: flex; align-items: center; justify-content: space-between; gap: 7px; min-width: 0; }
.mcp-switch-row { font-size: 11.5px; min-height: 24px; }
.mcp-entry { padding-block: 5px; display: grid; gap: 4px; min-width: 0; }
.mcp-entry + .mcp-entry, .mcp-bot-group + .mcp-bot-group { border-top: 1px solid var(--border); }
.mcp-entry-line > svg { flex: none; color: var(--muted-fg); }
.mcp-badge { flex: none; font-size: 10px; line-height: 1.35; padding: 2px 6px; border-radius: 20px; background: var(--muted); }
.mcp-badge.ok { background: color-mix(in srgb, #65b795 24%, var(--card)); }
.mcp-badge.info { background: color-mix(in srgb, #759bbf 24%, var(--card)); }
.mcp-badge.warn, .mcp-note.consent { background: color-mix(in srgb, var(--fin) 20%, var(--card)); }
.mcp-badge.danger { background: color-mix(in srgb, #d76b6b 23%, var(--card)); }
.mcp-note { padding: 6px 8px; border-radius: 7px; background: var(--tint); font-size: 11.5px; }
.mcp-cleanup .btn { margin-top: 5px; }
.mcp-remote { border-top: 1px solid var(--border); padding-top: 8px; }
.mcp-authorization { padding: 8px; border: 1px solid var(--border); border-radius: 9px; background: var(--bg); }
.mcp-authorization h4, .mcp-bot-group h4 { color: var(--primary); font-size: 12px; }
.mcp-details { min-width: 0; }
.mcp-details summary { cursor: pointer; color: var(--primary); font-size: 11.5px; }
.mcp-details[open] > summary { margin-bottom: 6px; }
.mcp-instruction { white-space: pre-wrap; overflow-wrap: anywhere; }
.mcp-manual summary { font-size: 12px; font-weight: 700; }
.segmented { display: flex; gap: 2px; padding: 2px; border-radius: 9px; background: var(--muted); }
.segment { flex: 1 1 0; min-width: 0; height: 26px; border: 0; border-radius: 7px; background: transparent; color: var(--muted-fg); font-size: 11.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.segment.on { background: var(--card); color: var(--fg); box-shadow: 0 1px 2px rgb(0 0 0 / .08); font-weight: 600; }
.status-dot { width: 8px; height: 8px; border-radius: 50%; box-sizing: border-box; flex-shrink: 0; }
.status-dot.working { background: #22c55e; box-shadow: 0 0 0 3px color-mix(in srgb, #22c55e 16%, transparent); }
.status-dot.blocked { background: #f59e0b; }
.status-dot.done, .status-dot.idle { background: transparent; border: 1.5px solid color-mix(in srgb, var(--muted-fg) 55%, transparent); }
html.dark .status-dot.working { background: #4ade80; }
.agent-icon { width: 18px; height: 18px; display: inline-flex; align-items: center; justify-content: center; flex-shrink: 0; color: color-mix(in srgb, var(--agent-color, var(--muted-fg)) 88%, #123a4d); }
.agent-initial { display: grid; place-items: center; width: 100%; height: 100%; background: var(--tint); color: var(--primary); font-size: 11px; font-weight: 700; border-radius: 5px; }
.agent-icon svg { width: 18px; height: 18px; display: block; }
html.dark .agent-icon, html[data-theme="dark"] .agent-icon { color: color-mix(in srgb, var(--agent-color, var(--muted-fg)) 58%, #ffffff); }
.bot-avatar.agent-icon { width: 26px; height: 26px; border-radius: 8px;
  border: 1px solid color-mix(in srgb, var(--agent-color, var(--muted-fg)) 22%, var(--border));
  background: color-mix(in srgb, var(--agent-color, var(--primary)) 13%, var(--card)); }
.directory-entry > .bot-avatar, .bot-profile > .bot-avatar { width: 35px; height: 35px; border-radius: 10px; }

/* ---- Orca hierarchy: bot → project → workspace → agent ---- */
.orca-tree { display: flex; flex-direction: column; gap: 1px; min-width: 0; }
.tree-notice { display: flex; align-items: center; gap: 6px; padding: 5px 8px; margin-bottom: 3px; border-radius: 8px; background: color-mix(in srgb, #eab308 11%, transparent); color: var(--muted-fg); font-size: 11px; }
.tree-group { font-size: 10px; letter-spacing: .3px; text-transform: uppercase; color: var(--muted-fg); padding: 9px 4px 2px; }
.tree-group.expandable { position: relative; cursor: pointer; }
.tree-group.hold-over { color: var(--fg); background: var(--target-soft); }
.tree-row.hold-over { background: var(--target-soft); }
/* The hold fills this bar while the pointer rests on a folded header. */
.expand-hold {
  position: absolute; left: 0; bottom: 0; height: 2px; border-radius: 0 2px 2px 0;
  width: calc(var(--hold, 0) * 100%); background: var(--target); pointer-events: none;
}
.tree-children { position: relative; margin-left: 13px; padding-left: 9px; border-left: 1px solid var(--border); display: flex; flex-direction: column; gap: 1px; min-width: 0; }
.tree-row {
  position: relative; display: flex; align-items: center; gap: 8px; width: 100%;
  padding: 5px 6px; border: 1px solid transparent; border-radius: 8px;
  background: transparent; color: inherit; text-align: left; min-width: 0; overflow: hidden;
  transition: background 80ms ease, border-color 80ms ease;
}
.tree-children > .tree-row::before { content: ""; position: absolute; left: -9px; top: 50%; width: 7px; height: 1px; background: var(--border); }
.tree-row:hover { background: var(--accent); }
.tree-row.on { background: var(--tint); border-color: var(--tint-strong); }
.tree-row.drop-over { background: var(--target-soft); border-color: var(--target); box-shadow: 0 0 0 2px var(--target-ring); }
.tree-row:focus-visible { outline: 2px solid var(--ring); outline-offset: 1px; }
.tree-bot { min-height: 42px; }
.tree-bot .agent-icon { width: 20px; height: 20px; }
.tree-bot .agent-icon svg { width: 20px; height: 20px; }
.tree-main { min-width: 0; display: flex; flex-direction: column; gap: 1px; flex: 1 1 auto; }
.tree-line { display: flex; align-items: center; gap: 6px; min-width: 0; }
.tree-name { font-size: 12.5px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
.tree-sub { font-size: 10.5px; color: var(--muted-fg); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 100%; }
.tree-host { font-size: 9.5px; color: var(--muted-fg); background: var(--muted); border-radius: 999px; padding: 1px 6px; flex-shrink: 0; max-width: 42%; overflow: hidden; text-overflow: ellipsis; }
.tree-project { min-height: 24px; padding: 3px 6px; color: var(--muted-fg); }
.tree-project .tree-name { font-size: 11.5px; font-weight: 600; color: var(--fg); }
.tree-chats { min-height: 24px; padding: 3px 6px; color: var(--muted-fg); }
.tree-chats .tree-name { font-size: 11px; font-weight: 500; }
.tree-caret { display: inline-flex; transform: rotate(90deg); transition: transform 90ms ease; color: var(--muted-fg); flex-shrink: 0; }
.tree-project.folded .tree-caret, .tree-chats.folded .tree-caret { transform: rotate(0deg); }
.tree-chat { min-height: 26px; padding: 4px 6px; cursor: pointer; }
.tree-chat .tree-name { font-size: 11.5px; font-weight: 500; }
.tree-ws { min-height: 34px; }
.tree-ws .tree-name { font-size: 12px; font-weight: 500; }
.tree-branch { font-family: var(--orca-font-mono, monospace); font-size: 10px; color: var(--muted-fg); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tree-code { margin-left: auto; font-size: 9.5px; font-weight: 700; letter-spacing: .4px; color: var(--muted-fg); background: var(--muted); border-radius: 5px; padding: 1px 5px; flex-shrink: 0; }
.tree-ws.drop-over .tree-code { color: #fff; background: var(--target); }
.tree-agent { min-height: 28px; padding: 4px 6px; cursor: default; }
.tree-agent.pickable { cursor: pointer; }
.tree-agent.worker { color: var(--muted-fg); }
.tree-type { font-size: 11.5px; font-weight: 600; white-space: nowrap; flex-shrink: 0; }
.tree-title { font-size: 11px; color: var(--muted-fg); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
.tree-tag { font-size: 9px; color: var(--muted-fg); border: 1px solid var(--border); border-radius: 999px; padding: 0 5px; flex-shrink: 0; }
.tree-field > .orca-tree { margin-top: 2px; padding: 4px; border: 1px solid var(--border); border-radius: 10px; background: var(--card); }
.tree-new { width: 100%; margin-top: 6px; }
.tree-new.drop-over { border-color: var(--target); color: var(--fg); background: var(--target-soft); }

/* ---- handoff status under a card ---- */
.handoff-bar { display: flex; align-items: center; gap: 6px; margin-top: 5px; padding: 4px 8px; border-radius: 8px; font-size: 11px; background: var(--muted); color: var(--muted-fg); min-width: 0; }
.handoff-dot { width: 6px; height: 6px; border-radius: 50%; flex-shrink: 0; background: #3b82f6; }
.handoff-text { min-width: 0; overflow-wrap: anywhere; }
.handoff-bar.working .handoff-dot { animation: pulse 1.4s infinite ease-in-out; }
.handoff-bar.done .handoff-dot { background: #22c55e; }
.handoff-bar.warn .handoff-dot { background: #f59e0b; }
.handoff-bar.error { color: var(--danger); background: color-mix(in srgb, var(--danger) 7%, transparent); }
.handoff-bar.error .handoff-dot { background: var(--danger); }
.handoff-bar.failed-reason { flex-wrap: wrap; align-items: flex-start; }
.handoff-bar.failed-reason .handoff-text { flex: 1 1 150px; display: flex; flex-direction: column; gap: 2px; }
.handoff-bar.failed-reason .handoff-dot { margin-top: 5px; }
.handoff-retry { flex: 0 0 auto; margin-left: auto; }
.handoff-error { font-size: 10.5px; color: var(--muted-fg); }
.handoff-error summary { cursor: pointer; color: var(--danger); }
.handoff-error code { display: block; margin-top: 3px; padding: 3px 5px; border-radius: 5px; background: var(--bg); font-size: 10.5px; white-space: pre-wrap; overflow-wrap: anywhere; max-height: 84px; overflow: auto; }
@keyframes pulse { 0%, 100% { opacity: 1; } 50% { opacity: .35; } }

.target-line { display: flex; align-items: center; gap: 7px; padding: 7px 9px; border: 1px solid var(--border); border-radius: 9px; background: var(--card); font-size: 11.5px; min-width: 0; }
.target-line.empty-target { color: var(--muted-fg); border-style: dashed; background: transparent; }
.target-line .grow { min-width: 0; overflow-wrap: anywhere; }
.sticky-actions { flex: 0 0 auto; border-top: 1px solid var(--border); background: var(--bg); padding: 9px 12px; display: flex; align-items: center; justify-content: space-between; gap: 8px; min-width: 0; }
.toolbar { flex: 0 0 auto; display: flex; align-items: center; gap: 7px; padding: 6px 10px; border-bottom: 1px solid var(--border); min-width: 0; }
.toolbar .titles { min-width: 0; display: flex; flex-direction: column; line-height: 1.25; }
.toolbar .titles strong { font-size: 12.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.toolbar .titles span { font-size: 10.5px; color: var(--muted-fg); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

@media (max-width: 320px) {
  .list-top { padding: 9px 9px 6px; }
  .chat-log { padding-inline: 8px; }
  .composer { padding: 6px 7px 8px; }
  .thread-top { padding: 5px 6px; }
}

.attachment-drafts,.attachment-file{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.attachment-draft{display:flex;align-items:center;gap:4px;max-width:100%;overflow-wrap:anywhere}
.attachment-draft img{width:34px;height:34px;object-fit:contain}
.attachment-file{padding:6px 0;overflow-wrap:anywhere}
.attachment-thumb{border:0;background:transparent;padding:0;cursor:zoom-in}
.attachment-thumb img{max-width:160px;max-height:120px;border-radius:6px;display:block}
.attachment-dialog{max-width:92vw;max-height:90vh;background:var(--popover);color:var(--popover-fg);border:1px solid var(--border);border-radius:10px}
.attachment-dialog img{max-width:82vw;max-height:66vh;object-fit:contain}
.attachment-dialog::backdrop{background:rgba(0,0,0,.65)}

/* Group and card thread views share the host theme with direct messages. */
.room-mark { display: inline-grid; place-items: center; flex: 0 0 auto; width: 34px; height: 34px; border-radius: 10px; background: var(--tint); color: var(--primary); }
.room-mark-thread { background: var(--accent); color: var(--accent-fg); }
.toolbar .room-mark { width: 26px; height: 26px; }
.room-pin { display: block; padding: 4px 10px; border: 0; border-bottom: 1px solid var(--border); text-align: left; background: var(--accent); color: var(--accent-fg); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.room-title { border: 0; background: none; text-align: left; font-weight: 680; padding: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.room-screen .titles > small { color: var(--muted-fg); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.room-members { flex: none; white-space: nowrap; }
.room-filters, .room-badges { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; }
.room-filters .segment { flex: 0 1 auto; padding: 2px 8px; }
.room-filters .on { background: var(--tint-strong); }
.room-badges:empty { display: none; }
.room-fields, .people-choices { display: flex; flex-direction: column; gap: 8px; }
.people-picker { min-width: 0; }
.people-choices { overflow: auto; max-height: 28vh; margin-top: 6px; }
.people-choices .check, .member-row { overflow-wrap: anywhere; }
.member-drawer .room-fields { gap: 6px; background: var(--bg); }
.member-drawer h3 { color: var(--muted-fg); font-size: 11.5px; margin: 6px 0 1px; }
.member-row { display: grid; grid-template-columns: 26px minmax(0, 1fr) auto; align-items: center; gap: 4px 8px;
  padding: 7px 8px; border: 1px solid var(--border); border-radius: 9px; background: var(--card); }
.member-identity { min-width: 0; line-height: 1.35; }
.member-name { display: flex; align-items: center; gap: 5px; }
.member-identity strong { font-size: 12px; }
.member-identity small { display: block; color: var(--muted-fg); font-size: 10.5px; }
.member-row .check { grid-column: 2; }
.member-row .btn { grid-column: 3; }
.card-progress { display: block; padding: 5px 8px; border-left: 2px solid var(--input); color: var(--muted-fg); font-size: 12px; overflow-wrap: anywhere; }
.chip.closed { background: color-mix(in srgb, #22c55e 16%, var(--card)); color: var(--fg); }
.room-composer .textarea { display: block; min-height: 32px; width: 100%; }
.trigger-notices { max-height: min(22vh, 160px); overflow-y: auto; }
.trigger-notices:empty { display: none; }
.mention-field { position: relative; min-width: 0; width: 100%; }
.mention-menu { position: absolute; bottom: 100%; left: 0; z-index: 4; padding: 6px; width: min(100%, 280px); max-height: min(30vh, 200px); overflow: auto; border: 1px solid var(--border); border-radius: 8px; background: var(--popover); color: var(--popover-fg); box-shadow: 0 4px 12px #0002; }
.mention-option { display: flex; align-items: center; gap: 7px; text-align: left; padding: 4px 6px; width: 100%; min-width: 0;
  border: 0; border-radius: 6px; background: transparent; overflow-wrap: anywhere; }
.mention-option-name { min-width: 0; }
.mention-option-name small { display: block; color: var(--muted-fg); font-size: 10px; }
.mention-all { display: inline-grid; place-items: center; flex: 0 0 22px; height: 22px; border-radius: 50%; background: var(--tint); }
.mention-option[aria-selected=true], .mention-option:hover { background: var(--accent); color: var(--accent-fg); }
.room-row .peer-main .chip, .room-message .chip { white-space: normal; overflow-wrap: anywhere; }
.list-top .conn-actions { flex-wrap: wrap; justify-content: flex-end; }
@media (max-width: 340px) {
  .room-screen .toolbar { gap: 5px; padding-inline: 6px; }
  .sticky-actions { flex-wrap: wrap; }
}

/* Compact inbox and permanent directory. */
@media (prefers-color-scheme: dark) {
  :root { --primary: #a3d4df; --primary-fg: #123A4D; --podpost-mark: ${PODPOST_SKY}; --podpost-dot: ${PODPOST_NIGHT_INK}; }
}
:root.dark, :root[data-theme="dark"] { --primary: #a3d4df; --primary-fg: #123A4D; --podpost-mark: ${PODPOST_SKY}; --podpost-dot: ${PODPOST_NIGHT_INK}; }
:root.light, :root[data-theme="light"] { --primary: #123A4D; --primary-fg: #fff; --podpost-mark: #123A4D; --podpost-dot: #fff; }
:root.dark .chat-screen, :root[data-theme="dark"] .chat-screen { --bubble-out: #214e66; }
.brand { color: var(--primary); font-weight: 700; }
.tab.active { color: var(--primary); }
.tab.active::after { left: 24%; right: 24%; bottom: 0; height: 3px; background: var(--primary); }
:focus-visible { outline: 2px solid var(--primary); outline-offset: -2px; }
.inbox-top { padding: 14px 12px 10px; gap: 10px; }
.inbox-top h2 { font-size: 19px; letter-spacing: -.5px; color: var(--primary); }
.inbox-tools { display: flex; align-items: center; gap: 4px; }
.inbox-tools .search { flex: 1; min-width: 0; margin-right: 2px; }
.inbox-top .search { background: color-mix(in srgb, var(--muted-fg) 8%, var(--bg)); }
.filter-chip { border: 0; border-radius: 99px; padding: 4px 7px; background: transparent; color: var(--muted-fg); font-size: 11.5px; }
.filter-chip[aria-pressed=true] { color: var(--primary); background: var(--tint); font-weight: 650; }
.menu-pill { background: var(--tint); color: var(--primary); white-space: nowrap; }
.menu-pill:hover, .menu-pill[aria-expanded=true] { background: var(--tint-strong); }
.shared-thread-meta { display: block; color: var(--muted-fg); font-size: 10.5px; }
.menu-anchor { display: inline-flex; align-items: center; flex: 0 0 auto; }
.create-btn, .more-btn { display: inline-grid; place-items: center; border: 0; padding: 0; }
.create-btn { width: 30px; height: 30px; border-radius: 9px; background: var(--primary); color: var(--primary-fg); }
.create-btn:hover { box-shadow: inset 0 0 0 2px var(--primary-fg); }
.more-btn { width: 27px; height: 24px; border-radius: 7px; background: var(--bg); color: var(--muted-fg); }
.more-btn:hover, .more-btn[aria-expanded=true] { background: var(--tint); color: var(--primary); }
.action-menu { position: fixed; z-index: 50; width: max-content; max-width: calc(100vw - 12px); max-height: 80vh; overflow-y: auto;
  display: grid; padding: 4px; border: 1px solid var(--border); border-radius: 10px; background: var(--popover); color: var(--popover-fg);
  box-shadow: 0 5px 18px rgb(0 0 0 / .14); }
.action-menu button { border: 0; padding: 7px 11px; border-radius: 6px; background: transparent; color: inherit; text-align: start; font-size: 12px; overflow-wrap: anywhere; }
.action-menu button:hover, .action-menu button:focus-visible { background: var(--tint); }
.action-menu button:disabled { color: var(--muted-fg); }
.peers { padding: 0 6px 12px; }
.conversation { position: relative; }
.conversation .peer { height: 59px; grid-template-columns: 35px minmax(0, 1fr); gap: 10px; padding: 7px 8px; }
.conversation:hover .peer, .conversation:focus-within .peer { background: var(--tint); }
.conversation .peer-main { gap: 3px; }
.conversation .peer-name { flex: 1; font-size: 13px; font-weight: 650; }
.conversation .peer-preview { flex: 1; min-width: 0; }
.row-line { display: flex; gap: 4px; align-items: center; min-width: 0; height: 17px; }
.row-line time { flex-shrink: 0; color: var(--muted-fg); font-size: 10px; }
.unread-dot { width: 7px; height: 7px; border-radius: 50%; background: #df6865; margin-inline: 2px; flex: 0 0 auto; }
.row-badge { flex: none; padding: 0 4px; font-size: 9.5px; line-height: 16px; border-radius: 4px; white-space: nowrap; }
.pending { background: color-mix(in srgb, var(--fin) 28%, var(--card)); color: var(--fg); }
.thread-status { color: var(--primary); background: var(--tint); }
.conversation-source { color: var(--muted-fg); background: var(--muted); }
.conversation > .menu-anchor { position: absolute; right: 5px; top: 4px; }
.conversation > .menu-anchor > button { opacity: 0; }
.conversation:hover > .menu-anchor > button, .conversation:focus-within > .menu-anchor > button,
.conversation > .menu-anchor > button[aria-expanded=true] { opacity: 1; }
.conversation:hover time, .conversation:focus-within time { visibility: hidden; }
@media (hover: none) {
  .conversation > .menu-anchor > button { opacity: 1; }
  .conversation .row-line time { margin-right: 28px; }
}
.empty-actions { display: flex; justify-content: center; flex-wrap: wrap; gap: 6px; margin-top: 6px; }
.directory { padding: 0 12px 16px; }
.directory-group { padding-block: 9px; }
.directory-group + .directory-group { border-top: 1px solid var(--border); }
.directory-group header, .directory-group h3, .directory-entry, .review-link { display: flex; align-items: center; gap: 7px; }
.directory-group header { justify-content: space-between; min-height: 27px; margin-bottom: 2px; }
.directory-group h3 { font-size: 12px; color: var(--primary); }
.directory > .directory-group h3 { flex: 1; min-width: 0; }
.directory-toggle { display: flex; align-items: center; gap: 6px; width: 100%; min-height: 28px; padding: 3px 4px;
  border: 0; border-radius: 6px; background: transparent; color: inherit; text-align: start; font-weight: inherit; }
.directory-toggle:hover { background: var(--tint); }
.directory-toggle svg { flex: none; color: var(--muted-fg); }
.directory-toggle[aria-expanded=true] svg { transform: rotate(90deg); }
.directory-count { color: var(--muted-fg); font-size: 11px; font-weight: 500; }
.directory-entry { background: transparent; color: var(--fg); border: 0; border-radius: 8px; text-align: left; }
.directory-entry { width: 100%; min-height: 46px; padding: 5px 4px; gap: 9px; }
.directory-entry:hover { background: var(--tint); }
.directory-entry strong, .directory-entry small { display: block; }
.directory-entry strong { font-size: 12.5px; font-weight: 600; }
.directory-entry small, .directory-entry > svg { color: var(--muted-fg); }
.bot-heading { font-size: 14px; }
.bot-detail { display: flex; flex-direction: column; gap: 12px; padding: 14px 12px; }
.bot-profile { display: flex; gap: 10px; align-items: center; padding: 12px; border: 1px solid var(--border); border-radius: 10px; background: var(--card); overflow-wrap: anywhere; }
.bot-metadata, .bot-presence { display: flex; align-items: center; gap: 5px; }
.bot-metadata { flex-wrap: wrap; margin-top: 4px; font-size: 11px; color: var(--muted-fg); }
.bot-metadata .chip { max-width: 100%; white-space: normal; }
.bot-actions { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
.bot-settings-link { align-self: flex-start; margin-top: auto; font-size: 11.5px; }
.review-link { padding: 8px 10px; border: 1px solid var(--border); border-radius: 9px; background: var(--card); text-align: left; }
.toast { pointer-events: none; width: max-content; display: flex; align-items: center; gap: 7px; }
.toast-undo { pointer-events: auto; border: 0; border-radius: 5px; background: var(--tint); color: var(--primary); padding: 3px 7px; white-space: nowrap; }
.inline-notice { display: flex; align-items: start; gap: 6px; margin: 4px 0; padding: 5px 7px; background: color-mix(in srgb, var(--muted-fg) 8%, var(--bg));
  border-radius: 7px; color: var(--muted-fg); font-size: 11.5px; }
.inline-notice details { flex: 1; min-width: 0; }
.inline-notice summary { display: flex; align-items: center; gap: 5px; cursor: pointer; line-height: 23px; }
.inline-notice summary::after { content: '⌄'; margin-left: auto; padding-inline: 2px; }
.inline-notice details[open] summary::after { transform: rotate(180deg); }
.inline-notice summary svg { flex-shrink: 0; }
.notice-detail { padding: 2px 0 3px 18px; overflow-wrap: anywhere; }
.room-message .card[data-state=closed] { border-inline-start: 3px solid #85b5a1; }
.room-message .card[data-state=failed] { border-inline-start: 3px solid #d98180; }
.room-message .card-actions .menu-anchor { margin-left: auto; }
.room-message .room-archive { margin-top: 8px; }
.room-message .card-progress { margin-top: 8px; }

.installed-list { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 4px; max-height: 180px; overflow: auto; }
.installed-agent { display: flex; align-items: center; gap: 6px; padding: 5px 6px; border: 1px solid var(--border); border-radius: 6px; background: var(--card); text-align: start; font-size: 11.5px; }
.installed-agent > span:last-child { overflow-wrap: anywhere; min-width: 0; }
.installed-agent[aria-pressed=true] { background: var(--tint); border-color: var(--primary); }
.agent-retry { display: flex; align-items: center; gap: 5px; color: var(--muted-fg); font-size: 11px; overflow-wrap: anywhere; }

.inbox-tools .inbox-type { width: auto; margin-inline-start: auto; height: 24px; min-width: 0; font-size: 11px; }
.inbox-tools .filter-chip { flex: none; }
.conversation mark { background: var(--tint-strong); color: inherit; border-radius: 2px; }
.hidden-conversations { margin: 8px 6px 0; padding: 7px 9px; border: 1px solid var(--border);
  border-radius: 9px; color: var(--muted-fg); font-size: 11.5px; overflow-wrap: anywhere; }
.hidden-conversations summary { cursor: pointer; }
.hidden-conversations .row { margin-top: 5px; }
.hidden-conversations small { display: block; }
.mcp-instruction code { display: block; overflow-wrap: anywhere; }
`
