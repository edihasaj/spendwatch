export const CAPACITY_CARD_CSS = `
.account-jump{display:none;max-width:52%;min-width:0;min-height:44px;padding:0 8px;color:var(--ink);background:var(--surface);border:1px solid var(--line);border-radius:7px;font:600 12px "Manrope",sans-serif}
.accounts{margin-top:12px;display:grid;grid-template-columns:repeat(4,minmax(0,1fr));align-items:stretch;gap:12px}
.account-card.row-start{grid-column-start:1}
.account-card.wide{grid-column-end:span 2}
.account-card{min-width:0;scroll-margin-top:12px;display:flex;flex-direction:column;padding:14px 16px 0;border:1px solid var(--line);border-radius:10px;background:var(--card-fill,linear-gradient(145deg,#151a20,#0f1318));box-shadow:0 2px 5px rgb(0 0 0 / .05);animation:enter .25s both;animation-delay:var(--delay)}
.account-card:focus-visible,.account-jump:focus-visible{outline:2px solid var(--cyan);outline-offset:3px}
.account-card:before{content:"";width:28px;height:3px;margin:-15px 0 11px;border-radius:0 0 2px 2px;background:var(--accent)}
.account-head{display:flex;align-items:flex-start;justify-content:space-between;gap:10px}
.identity{min-width:0;flex:1}
.provider-label{display:block;margin-bottom:2px;color:var(--accent);font:9px "Fragment Mono",monospace;text-transform:uppercase;letter-spacing:.06em}
.identity h2{margin:0;font-size:16px;line-height:1.2;letter-spacing:-.02em;overflow-wrap:anywhere}
.account-email{display:block;margin-top:3px;color:var(--muted);font:11px/1.4 "Fragment Mono",monospace;overflow-wrap:anywhere}
.account-meta{flex:0 1 auto;max-width:43%;text-align:right}
.account-meta strong{display:block;color:var(--muted);font:11px/1.4 "Fragment Mono",monospace;overflow-wrap:anywhere}
.account-credits{display:flex;flex-wrap:wrap;gap:3px 10px;margin-top:7px}
.account-credits:empty{display:none}
.credits{color:var(--accent);font:11px/1.4 "Fragment Mono",monospace;overflow-wrap:anywhere}
.updated{display:block;margin-top:3px;color:var(--muted);font:10px/1.4 "Fragment Mono",monospace}
.limits{display:grid;grid-template-columns:minmax(0,1fr);gap:10px;margin-top:12px;padding:10px 0 12px;border-top:1px solid var(--line)}
.limit-head,.limit-meta,.pace{display:flex;justify-content:space-between;gap:8px;align-items:baseline;flex-wrap:wrap}
.limit-head span{color:var(--secondary,#b9c1c8);font-size:12px;font-weight:600}
.limit-head strong{font:600 22px/1.1 "Manrope",sans-serif;letter-spacing:-.04em;font-variant-numeric:tabular-nums}
.track{position:relative;height:6px;margin:6px 0;background:var(--track-bg,#080a0d);border:1px solid var(--line);border-radius:99px}
.track>i{display:block;max-width:100%;height:100%;background:var(--accent,var(--cyan));border-radius:99px;animation:fill .6s both}
.limit.warn .track>i{background:var(--warn)}.limit.danger .track>i{background:var(--danger)}
.pace-marker{--marker-color:var(--marker-good,#a8ffb9);position:absolute;z-index:2;top:50%;left:var(--pace-position);display:flex;height:9px;gap:2px;transform:translate(-50%,-50%);pointer-events:none}
.pace-marker b{display:block;width:2px;height:100%;border-radius:2px;background:var(--marker-color);box-shadow:0 0 0 1px var(--marker,#020304),0 0 7px var(--marker-color)}
.pace-marker.deficit{--marker-color:var(--marker-danger,#ff776d)}
.limit-meta{color:var(--muted);font:11px/1.4 "Fragment Mono",monospace;justify-content:flex-end}
.limit-meta.split{justify-content:space-between}
.pace{margin-top:3px;color:var(--secondary,#aab3ba);font:11px/1.4 "Fragment Mono",monospace}
.pace strong{color:var(--accent);font-weight:400}
.limit.unreadable .limit-head strong{color:var(--warn);font-size:11px}
.limit.unreadable .pace{color:var(--muted)}
/* The Farm line is a run of figures, not one headline; at headline size it
 * wraps across several lines and makes the card much taller. */
.limit.farm .limit-head strong{font:11px/1.4 "Fragment Mono",monospace;letter-spacing:0;text-align:right}
.track.stale>i{background:var(--muted);opacity:.4}
.limit.balance .limit-meta{margin-top:4px}
.capacity-plan{margin-top:auto;border-top:1px solid var(--line)}
.capacity-plan>summary{display:flex;align-items:center;gap:8px;min-height:36px;cursor:pointer;list-style:none;font:10px "Fragment Mono",monospace}
.capacity-plan>summary::-webkit-details-marker{display:none}
.capacity-plan>summary:after{content:"⌄";color:var(--muted);transition:transform .15s}
.capacity-plan[open]>summary:after{transform:rotate(180deg)}
.capacity-plan>summary:focus-visible{outline:2px solid var(--cyan);outline-offset:2px;border-radius:4px}
.plan-action{color:var(--good)}.action-more .plan-action{color:var(--danger)}
.action-less .plan-action,.action-rebalance .plan-action{color:var(--warn)}
.action-measure .plan-action{color:var(--muted)}
.plan-projection{margin-left:auto;color:var(--muted)}
.plan-body{padding:4px 0 12px;color:var(--muted);font-size:11px;line-height:1.5}
.plan-target{display:flex;flex-wrap:wrap;gap:4px 8px;font:9px/1.5 "Fragment Mono",monospace}
.plan-target strong{color:var(--ink);font-weight:400;margin-left:auto}
.plan-body p{margin:8px 0 0}
/* Split cards put their quota windows side by side; each window stacks its
 * label over the large figure so the figure keeps its size in a narrow column. */
.split .limits{grid-template-columns:repeat(auto-fit,minmax(min(100%,140px),1fr));column-gap:18px}
.split .limit-head{flex-direction:column;align-items:flex-start;gap:2px}
.split .limit-meta{justify-content:flex-start}
.split .limit-head strong.word{font-size:17px;line-height:1.3}
/* Gemini lists one row per model allowance under its Pro/Flash group label.
 * A stale row keeps its figure but loses the live ink colour, so a row that is
 * no longer a current reading never reads as one. */
.gemini-group{display:grid;grid-template-columns:1fr;gap:5px;padding-top:8px;border-top:1px dashed var(--line)}
.gemini-group-label{color:var(--accent);font:9px "Fragment Mono",monospace;text-transform:uppercase;letter-spacing:.09em}
.gemini-row{display:grid;grid-template-columns:minmax(0,1fr) auto auto auto;gap:8px;align-items:baseline;color:var(--muted);font:10px/1.4 "Fragment Mono",monospace}
.gemini-row span{overflow-wrap:anywhere}
.gemini-row strong{color:var(--ink);font-weight:400}
.gemini-row[data-freshness="stale"] strong,.gemini-row[data-freshness="expired"] strong{color:var(--muted)}
.gemini-row .reset{color:var(--subtle,#6e7881)}
.or-models .or-row>span:first-child{white-space:normal;overflow-wrap:anywhere}
@media(min-width:1200px) and (max-height:1050px){
  .shell{padding-top:12px;padding-bottom:12px}
  .topbar{padding-bottom:10px}
  .accounts{gap:10px}
  .account-card{padding:10px 14px 0}
  .account-card:before{margin-top:-11px;margin-bottom:7px}
  .limits{gap:8px;margin-top:8px;padding:8px 0}
  .capacity-plan>summary{min-height:30px}
}
@media(max-width:1199px){.accounts{grid-template-columns:repeat(3,minmax(0,1fr))}}
@media(max-width:959px){.accounts{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media(max-width:639px){
  .accounts{grid-template-columns:minmax(0,1fr);gap:10px}
  .account-card.wide{grid-column-end:auto}
  .account-jump:not([hidden]){display:block;margin:8px 0 0 auto}
  .capacity-plan>summary,.openrouter-details>summary{min-height:44px}
  .gemini-row{grid-template-columns:minmax(0,1fr) auto}
  .gemini-row .reset{text-align:right}
  .button.icon{width:44px;height:44px}
}
@media(max-width:639px) and (min-height:500px){
  .account-jump{position:sticky;top:8px;z-index:5}
  .account-card{scroll-margin-top:68px}
}
`;
