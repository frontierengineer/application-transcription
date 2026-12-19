// Transcription's own CSS: only the arrangement particular to its views,
// written with the Design System's tokens; the view frame's stylesheet draws
// every control, badge, table and notice.
export const settingsCss = `
body { margin: 0; background: var(--frontier-color-background); }
.settings { inline-size: 100%; max-inline-size: 44rem; box-sizing: border-box; padding: var(--frontier-space-5); }
.settings .lead { margin: 0; color: var(--frontier-color-text-muted); }
.settings .models { display: grid; gap: var(--frontier-space-2); }
.settings label.model { inline-size: auto; align-items: flex-start; padding: var(--frontier-space-2) var(--frontier-space-3); border-radius: var(--frontier-radius-medium); background: var(--frontier-color-surface-sunken); }
.settings label.model:has(input:checked) { background: var(--frontier-color-selected); }
.settings label.model input { margin-block-start: 0.2em; }
.settings .model-text { display: grid; gap: 2px; }
.settings .model-text strong { font-weight: 600; }
.settings .model-text small { color: var(--frontier-color-text-muted); }
.settings .numbers { display: grid; gap: var(--frontier-space-4); grid-template-columns: repeat(auto-fill, minmax(16rem, 1fr)); }
.settings .models > *, .settings .numbers > * { margin: 0; }
.settings .numbers input { inline-size: 10rem; }
.settings h2 { font-size: var(--frontier-font-size-heading-4); margin: 0; }
.settings.trial { padding-block-start: 0; }
.settings .trial-said { margin: 0; overflow-wrap: anywhere; }
.settings .trial-said:empty { display: none; }
.settings [role="status"]:empty, .settings [role="alert"]:empty { display: none; }
`;

export const activityCss = `
html, body { block-size: 100%; margin: 0; }
body { overflow: hidden; background: var(--frontier-color-background); }
.activity { block-size: 100vh; }
.activity frontier-empty { margin-block: auto; }
.worker + .worker { margin-block-start: var(--frontier-space-6); }
.worker-head { position: sticky; inset-block-start: 0; z-index: 1; background: var(--frontier-color-background); padding-block: var(--frontier-space-2); }
.worker-head h2 { font-size: var(--frontier-font-size-heading-4); margin: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.worker-head .summary { margin: 0; font-size: var(--frontier-font-size-small); color: var(--frontier-color-text-muted); }
.worker-head .titles { min-inline-size: 0; flex: 1; display: grid; gap: 2px; }
.events td { padding: var(--frontier-space-1) var(--frontier-space-2); vertical-align: baseline; }
.events td.when, .events td.took { white-space: nowrap; color: var(--frontier-color-text-muted); }
.events td.took { text-align: end; }
.events td.detail { overflow-wrap: anywhere; }
.events tr[data-slow] td.took { color: var(--frontier-color-warning); font-weight: 600; }
.events tr[data-stream=""] td.detail { color: var(--frontier-color-text-muted); }
.activity [role="alert"]:empty { display: none; }
`;

export const historyCss = `
body { margin: 0; background: var(--frontier-color-background); }
.history { box-sizing: border-box; padding: var(--frontier-space-4); text-align: start; }
.history .top h1 { flex: 1; margin: 0; font-size: var(--frontier-font-size-heading-4); }
.history .dictated { display: grid; gap: var(--frontier-space-2); padding: var(--frontier-space-3); border-radius: var(--frontier-radius-medium); background: var(--frontier-color-surface-sunken); }
.history .dictated .head { min-inline-size: 0; }
.history .dictated .why { margin: 0; overflow-wrap: anywhere; color: var(--frontier-color-text-muted); font-size: var(--frontier-font-size-small); }
.history .dictated .when { margin-inline-start: auto; white-space: nowrap; color: var(--frontier-color-text-muted); font-size: var(--frontier-font-size-small); }
.history .dictated .said { margin: 0; overflow-wrap: anywhere; white-space: pre-wrap; user-select: text; }
.history .muted { margin: 0; color: var(--frontier-color-text-muted); }
.history frontier-empty { margin-block: var(--frontier-space-6); }
.history [role="status"], .history [role="alert"] { margin: 0; }
.history [role="status"]:empty, .history [role="alert"]:empty { display: none; }
`;
