'use client';

import { useState, useEffect, useRef, useCallback } from 'react';
import { normalizeNavInput, resolveHref, pushHistory, backTarget, forwardTarget, emptyHistory, type NavHistory } from './nav';
import { makeTab, tabLabel, upsertTab, updateTab, closeTab, storeTabs, parseStoredTabs, type MirrorTab } from './tabs';

/* ─── Types ──────────────────────────────────────────────────────────────────── */

type LogTag = 'SYS' | 'GDG' | 'AI' | 'ACT' | 'OK' | 'WARN' | 'ERR';
type Tier = 'hollow' | 'partial' | 'vdom' | 'mobile-api' | 'cache' | 'text';
type ConnStatus = 'disconnected' | 'connecting' | 'connected' | 'polling' | 'error';

interface LogEntry {
  id: string;
  tag: LogTag;
  message: string;
  timestamp: string;
  gdgMap?: string;
  confidence?: number;
  tier?: Tier;
  dedupKey?: string;
}

/* ─── Design tokens ──────────────────────────────────────────────────────────── */

const FONT = `'JetBrains Mono', 'Berkeley Mono', 'IBM Plex Mono', monospace`;

/* Default page when the Mirror opens with no session, and for new tabs.
   Brave Search is the agent's front door: it perceives cleanly through
   hollow (unlike Google or DuckDuckGo, which bot-check datacenter IPs),
   and /api/search wraps it for structured results. A results page, not
   the Brave homepage: the homepage is a JS app shell that renders blank
   in the Ghost DOM, while results are server-rendered with the search
   box and clickable results visible. */
const DEFAULT_URL = 'https://search.brave.com/search?q=latest+technology+news';

const TIER_STYLE: Record<string, { text: string; bg: string }> = {
  hollow:       { text: '#27c93f', bg: 'rgba(39,201,63,0.12)' },
  vdom:         { text: '#9b5de5', bg: 'rgba(155,93,229,0.12)' },
  text:         { text: '#0ea5e9', bg: 'rgba(14,165,233,0.12)' },
  cache:        { text: '#f59e0b', bg: 'rgba(245,158,11,0.12)' },
  'mobile-api': { text: '#3b82f6', bg: 'rgba(59,130,246,0.12)' },
  partial:      { text: '#ff5f56', bg: 'rgba(255,95,86,0.12)' },
};

/* ─── Ghost DOM skin themes ────────────────────────────────────────────────────
   Playful desktop backgrounds for the Mirror: each theme paints both the
   desktop wallpaper behind the window and the injected skin background
   inside the Ghost DOM, with a translucent panel behind page content so
   text stays readable. Pure CSS gradients, no image assets: the Bliss
   homage recreates the rolling-hill composition (sky, soft clouds, green
   hill) from gradients alone. Dark is the original skin and the default. */

type SkinThemeId = 'dark' | 'bliss' | 'matrix' | 'synthwave' | 'aurora';

interface SkinTheme {
  id: SkinThemeId;
  label: string;
  swatch: string;
  background: string;
  panel: string;
  panelRadius: string;
  panelShadow: string;
  panelMargin: string;
  panelMaxWidth: string;
  backdrop: string;
  font: string;
  text: string;
  heading: string;
  link: string;
  visited: string;
  muted: string;
  inputBg: string;
  border: string;
  codeBg: string;
  buttonBg: string;
  buttonText: string;
  buttonBorder: string;
}

const SANS = 'ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,Helvetica,Arial,sans-serif';

const SKIN_THEMES: SkinTheme[] = [
  {
    id: 'dark', label: 'Dark', swatch: '#0d0d1a',
    background: '#0d0d1a',
    panel: '#0d0d1a', panelRadius: '0', panelShadow: 'none',
    panelMargin: '0 auto', panelMaxWidth: '1080px', backdrop: 'none',
    font: SANS,
    text: '#e8e8f2', heading: '#ffffff', link: '#5eead4', visited: '#c4b5fd',
    muted: '#a5a5c0', inputBg: '#17172b', border: '#34345a', codeBg: '#17172b',
    buttonBg: '#134e4a', buttonText: '#ccfbf1', buttonBorder: '#0d9488',
  },
  {
    id: 'bliss', label: 'Bliss', swatch: 'linear-gradient(180deg,#55a3ea 55%,#67b53d 56%)',
    background: [
      'radial-gradient(ellipse 240px 62px at 16% 16%, rgba(255,255,255,0.95) 0%, rgba(255,255,255,0.55) 45%, rgba(255,255,255,0) 72%)',
      'radial-gradient(ellipse 320px 74px at 74% 11%, rgba(255,255,255,0.92) 0%, rgba(255,255,255,0.5) 45%, rgba(255,255,255,0) 72%)',
      'radial-gradient(ellipse 170px 46px at 46% 27%, rgba(255,255,255,0.85) 0%, rgba(255,255,255,0) 70%)',
      'radial-gradient(ellipse 150px 40px at 90% 30%, rgba(255,255,255,0.8) 0%, rgba(255,255,255,0) 70%)',
      'radial-gradient(ellipse 70% 45% at 92% 108%, rgba(24,84,16,0.45) 0%, rgba(24,84,16,0) 70%)',
      'radial-gradient(ellipse 135% 62% at 38% 116%, #8fd45a 0%, #67b53d 55%, #4c982c 82%, #3f8626 97%, rgba(63,134,38,0) 100%)',
      'linear-gradient(180deg, #2b78d6 0%, #55a3ea 34%, #9fd0f4 56%, #d9eefb 74%, #eef8fd 100%)',
    ].join(','),
    panel: 'rgba(8,32,18,0.78)', panelRadius: '16px',
    panelShadow: '0 18px 50px rgba(10,50,20,0.45)',
    panelMargin: '26px auto 40px', panelMaxWidth: '980px',
    backdrop: 'blur(8px) saturate(1.2)',
    font: 'Tahoma,Verdana,"Segoe UI",sans-serif',
    text: '#eef7e8', heading: '#ffffff', link: '#8be9c3', visited: '#d8b4fe',
    muted: '#b9d6ae', inputBg: 'rgba(6,26,14,0.85)', border: 'rgba(167,243,201,0.35)',
    codeBg: 'rgba(6,26,14,0.8)',
    buttonBg: '#2f7d1e', buttonText: '#f0fdf4', buttonBorder: '#57a83a',
  },
  {
    id: 'matrix', label: 'Matrix', swatch: 'linear-gradient(180deg,#021207,#003d14)',
    background: [
      'repeating-linear-gradient(90deg, rgba(0,255,65,0.08) 0, rgba(0,255,65,0.08) 1px, rgba(0,0,0,0) 1px, rgba(0,0,0,0) 26px)',
      'repeating-linear-gradient(0deg, rgba(0,255,65,0.05) 0, rgba(0,255,65,0.05) 1px, rgba(0,0,0,0) 1px, rgba(0,0,0,0) 18px)',
      'radial-gradient(ellipse 80% 55% at 50% 0%, rgba(0,90,32,0.5) 0%, rgba(0,0,0,0) 65%)',
      'linear-gradient(180deg, #021207 0%, #000000 70%)',
    ].join(','),
    panel: 'rgba(0,10,3,0.84)', panelRadius: '10px',
    panelShadow: '0 18px 50px rgba(0,0,0,0.8)',
    panelMargin: '26px auto 40px', panelMaxWidth: '980px',
    backdrop: 'blur(6px)',
    font: 'ui-monospace,"Cascadia Mono",Consolas,monospace',
    text: '#c9ffd8', heading: '#eafff0', link: '#00ff41', visited: '#22c55e',
    muted: '#6fae7f', inputBg: 'rgba(0,24,8,0.9)', border: 'rgba(0,255,65,0.35)',
    codeBg: 'rgba(0,30,10,0.85)',
    buttonBg: '#003d14', buttonText: '#00ff41', buttonBorder: '#00ff41',
  },
  {
    id: 'synthwave', label: 'Synthwave', swatch: 'linear-gradient(180deg,#3b0f63,#ff2975 70%,#ff8c42)',
    background: [
      'repeating-linear-gradient(90deg, rgba(255,41,117,0.35) 0, rgba(255,41,117,0.35) 1px, rgba(0,0,0,0) 1px, rgba(0,0,0,0) 52px) bottom / 100% 24% no-repeat',
      'repeating-linear-gradient(0deg, rgba(255,41,117,0.3) 0, rgba(255,41,117,0.3) 1px, rgba(0,0,0,0) 1px, rgba(0,0,0,0) 34px) bottom / 100% 24% no-repeat',
      'radial-gradient(circle 150px at 50% 66%, rgba(255,214,90,0.95) 0%, rgba(255,140,66,0.85) 55%, rgba(255,41,117,0) 72%)',
      'linear-gradient(180deg, #160433 0%, #3b0f63 32%, #8b1e7a 54%, #ff2975 70%, #ff8c42 79%, #1c0538 79.5%, #0d0221 100%)',
    ].join(','),
    panel: 'rgba(24,4,48,0.8)', panelRadius: '16px',
    panelShadow: '0 18px 50px rgba(20,0,40,0.7)',
    panelMargin: '26px auto 40px', panelMaxWidth: '980px',
    backdrop: 'blur(8px) saturate(1.2)',
    font: SANS,
    text: '#ffe9f6', heading: '#ffffff', link: '#01cdfe', visited: '#ff71ce',
    muted: '#c9a7d8', inputBg: 'rgba(30,6,58,0.9)', border: 'rgba(255,113,206,0.4)',
    codeBg: 'rgba(30,6,58,0.85)',
    buttonBg: '#8b1e7a', buttonText: '#ffe9f6', buttonBorder: '#ff2975',
  },
  {
    id: 'aurora', label: 'Aurora', swatch: 'linear-gradient(135deg,#2dd4bf,#8b5cf6 55%,#ec4899)',
    background: [
      'radial-gradient(ellipse 62% 52% at 14% 8%, rgba(45,212,191,0.55) 0%, rgba(45,212,191,0) 70%)',
      'radial-gradient(ellipse 58% 50% at 86% 14%, rgba(139,92,246,0.6) 0%, rgba(139,92,246,0) 70%)',
      'radial-gradient(ellipse 55% 48% at 72% 88%, rgba(236,72,153,0.45) 0%, rgba(236,72,153,0) 70%)',
      'radial-gradient(ellipse 50% 45% at 18% 92%, rgba(59,130,246,0.5) 0%, rgba(59,130,246,0) 70%)',
      'linear-gradient(160deg, #0b1026 0%, #1b1040 55%, #0d1b3e 100%)',
    ].join(','),
    panel: 'rgba(13,16,38,0.74)', panelRadius: '16px',
    panelShadow: '0 18px 50px rgba(5,8,30,0.65)',
    panelMargin: '26px auto 40px', panelMaxWidth: '980px',
    backdrop: 'blur(10px) saturate(1.3)',
    font: SANS,
    text: '#e8eaf6', heading: '#ffffff', link: '#5eead4', visited: '#c4b5fd',
    muted: '#a5a5c0', inputBg: 'rgba(20,24,52,0.9)', border: 'rgba(148,163,255,0.35)',
    codeBg: 'rgba(20,24,52,0.85)',
    buttonBg: '#3730a3', buttonText: '#e0e7ff', buttonBorder: '#6366f1',
  },
];

const THEME_STORAGE_KEY = 'hollow:mirror-theme';

function themeById(id: SkinThemeId): SkinTheme {
  return SKIN_THEMES.find(t => t.id === id) ?? SKIN_THEMES[0];
}

const TAG_STYLE: Record<LogTag, { text: string; bg: string }> = {
  SYS:  { text: 'rgba(255,255,255,0.4)',  bg: 'transparent' },
  GDG:  { text: '#818cf8',               bg: 'rgba(129,140,248,0.08)' },
  AI:   { text: '#34d399',               bg: 'rgba(52,211,153,0.08)' },
  ACT:  { text: '#60a5fa',               bg: 'rgba(96,165,250,0.08)' },
  OK:   { text: '#34d399',               bg: 'transparent' },
  WARN: { text: '#fbbf24',               bg: 'transparent' },
  ERR:  { text: '#f87171',               bg: 'transparent' },
};

/* ─── Utilities ──────────────────────────────────────────────────────────────── */

function fmtTime(iso: string): string {
  try {
    return new Date(iso).toLocaleTimeString('en-US', {
      hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit',
    });
  } catch { return '--:--:--'; }
}

function confColor(s: number) {
  return s >= 0.8 ? '#27c93f' : s >= 0.5 ? '#ff9f0a' : '#ff5f56';
}

function uid() { return `${Date.now()}-${Math.random().toString(36).slice(2)}`; }

export function injectHollowScript(html: string, sessionUrl?: string, theme: SkinTheme = SKIN_THEMES[0]): string {
  const baseTag = sessionUrl && sessionUrl !== '—' ? `<base href="${sessionUrl}">` : '';
  /* Ghost DOM base skin. Two layers, both zero-specificity via :where()
     so any rule the page itself ships wins over ours:
     1. A floor that always applies (media cannot overflow the pane).
     2. A readable skin scoped to html.hollow-skin, which the script
        below only enables when the page rendered unstyled (default serif
        font and transparent body background, e.g. Brave Search results,
        whose CSS never applies in the Ghost DOM). Pages with working CSS
        (BBC, HN) never get the class and render exactly as before.
     The skin is themed (see SKIN_THEMES): the theme background paints
     the html element, content sits on a translucent panel so text stays
     readable over any backdrop. Dark reproduces the original skin.
     No !important anywhere: on a truly unstyled page there is nothing to
     fight, and if page CSS arrives late it should override the skin. */
  const t = theme;
  const style = `<style data-hollow-skin>
:where(img,video,iframe,embed,object){max-width:100%}
:where(html.hollow-skin){color-scheme:dark;background:${t.background};background-attachment:fixed;min-height:100%}
:where(html.hollow-skin) :where(body){background:${t.panel};color:${t.text};font-family:${t.font};font-size:16px;line-height:1.6;margin:${t.panelMargin};padding:28px 36px 64px;max-width:${t.panelMaxWidth};border-radius:${t.panelRadius};box-shadow:${t.panelShadow};backdrop-filter:${t.backdrop};-webkit-backdrop-filter:${t.backdrop}}
:where(html.hollow-skin) :where(a){color:${t.link};text-decoration:none}
:where(html.hollow-skin) :where(a:hover){text-decoration:underline}
:where(html.hollow-skin) :where(a:visited){color:${t.visited}}
:where(html.hollow-skin) :where(h1,h2,h3,h4){color:${t.heading};line-height:1.25;margin:1em 0 .45em}
:where(html.hollow-skin) :where(h1){font-size:30px}
:where(html.hollow-skin) :where(h2){font-size:24px}
:where(html.hollow-skin) :where(h3){font-size:19px}
:where(html.hollow-skin) :where(p,li){margin:.5em 0}
:where(html.hollow-skin) :where(ul,ol){padding-left:1.4em}
:where(html.hollow-skin) :where(small){color:${t.muted}}
:where(html.hollow-skin) :where(input,textarea,select){background:${t.inputBg};color:${t.text};border:1px solid ${t.border};border-radius:8px;padding:9px 12px;font:inherit}
:where(html.hollow-skin) :where(input[type="search"],input[type="text"]){width:min(560px,90%)}
:where(html.hollow-skin) :where(button,input[type="submit"],input[type="button"]){background:${t.buttonBg};color:${t.buttonText};border:1px solid ${t.buttonBorder};border-radius:8px;padding:7px 14px;cursor:pointer;font:inherit}
:where(html.hollow-skin) :where(img){height:auto;border-radius:6px}
:where(html.hollow-skin) :where(svg){max-width:28px;max-height:28px}
:where(html.hollow-skin) :where(table){border-collapse:collapse}
:where(html.hollow-skin) :where(td,th){border:1px solid ${t.border};padding:6px 10px}
:where(html.hollow-skin) :where(hr){border:0;border-top:1px solid ${t.border}}
:where(html.hollow-skin) :where(code,pre){background:${t.codeBg};border-radius:6px}
:where(html.hollow-skin) :where(pre){padding:12px;overflow:auto}
</style>`;
  const script = `<script>
(function(){
  /* Must match the canonical actionable contract exactly
     (lib/hollow/actionable.ts) or badge IDs point at different
     elements server-side. Every match gets an ID, visible or not. */
  var SEL='a, button, input, select, textarea, [role], [onclick], [tabindex], [contenteditable], [aria-selected]';
  var ROLES={button:1,link:1,checkbox:1,radio:1,textbox:1,searchbox:1,combobox:1,listbox:1,menuitem:1,menuitemcheckbox:1,menuitemradio:1,tab:1,switch:1,option:1,treeitem:1,slider:1,spinbutton:1};
  function isActionable(el){
    var tag=el.tagName.toLowerCase();
    if(tag==='input')return (el.getAttribute('type')||'text').toLowerCase()!=='hidden';
    if(tag==='button'||tag==='select'||tag==='textarea')return true;
    if(tag==='a'&&el.hasAttribute('href'))return true;
    var roles=(el.getAttribute('role')||'').trim().toLowerCase().split(/\s+/);
    if(roles.some(function(r){return ROLES[r];}))return true;
    if(el.hasAttribute('aria-selected'))return true;
    var parent=el.parentElement;
    if(parent){
      var proles=(parent.getAttribute('role')||'').trim().toLowerCase().split(/\s+/);
      if(proles.some(function(r){return r==='listbox'||r==='menu'||r==='menubar'||r==='tree';})&&
         !roles.some(function(r){return r==='presentation'||r==='none'||r==='group'||r==='separator'||r==='heading';})&&
         tag!=='option'&&tag!=='optgroup')return true;
    }
    if(el.hasAttribute('onclick'))return true;
    var ti=el.getAttribute('tabindex');
    if(ti!==null&&ti.trim()!=='-1')return true;
    var ce=el.getAttribute('contenteditable');
    if(ce!==null&&ce.toLowerCase()!=='false')return true;
    return false;
  }
  function listActionable(){
    return Array.from(document.querySelectorAll(SEL)).filter(function(el){
      if(!isActionable(el))return false;
      var n=el.parentElement;
      while(n){var t=n.tagName.toLowerCase();if(t==='head'||t==='template'||t==='noscript'||t==='svg'||t==='math')return false;n=n.parentElement;}
      return true;
    });
  }
  function applySkinIfUnstyled(){
    if(!document.body)return;
    /* Three signals must agree, because body alone lies: BBC reports a
       default serif body font and transparent background (its styling
       lives on wrappers and inline style tags) and must never be skinned.
       1. Sampled text elements mostly render in the default serif.
       2. Almost no CSS rules actually applied (failed external sheets
          have zero rules; loaded cross-origin sheets throw on access and
          count as applied; our own skin sheet is excluded).
       3. Body background is transparent.
       If page CSS arrives after this runs, the zero-specificity skin
       simply loses to it, so an early skin is a floor, not a fight. */
    var sampled=0,defaultCount=0;
    var els=document.querySelectorAll('h1,h2,h3,p,a,li');
    for(var i=0;i<els.length&&sampled<12;i++){
      if(!(els[i].textContent||'').trim())continue;
      sampled++;
      /* First family only, quotes stripped: computed style reports
         '"Times New Roman"', and a stack like 'Inter, Times' is styled. */
      var ff=(window.getComputedStyle(els[i]).fontFamily||'').toLowerCase()
        .split(',')[0].replace(/["']/g,'').trim();
      if(ff===''||ff==='serif'||ff==='times new roman'||ff==='times'
        ||ff==='liberation serif'||ff==='dejavu serif')defaultCount++;
    }
    if(sampled<3||defaultCount/sampled<0.7)return;
    var rules=0;
    for(var j=0;j<document.styleSheets.length;j++){
      var sheet=document.styleSheets[j];
      var owner=sheet.ownerNode;
      if(owner&&owner.getAttribute&&owner.getAttribute('data-hollow-skin')!==null)continue;
      try{rules+=sheet.cssRules?sheet.cssRules.length:0;}catch(e){rules+=999;}
      if(rules>=25)return;
    }
    var bg=window.getComputedStyle(document.body).backgroundColor||'';
    if(bg===''||bg==='transparent'||bg==='rgba(0, 0, 0, 0)'){
      document.documentElement.classList.add('hollow-skin');
    }
  }
  function idOf(el){
    if(!el||!el.getAttribute)return null;
    var v=el.getAttribute('data-hollow-id');
    return v?parseInt(v,10):null;
  }
  function gatherForm(form,submitter){
    var fields=[];
    Array.from(form.elements||[]).forEach(function(f){
      if(f.disabled)return;
      var type=(f.type||'').toLowerCase();
      if(type==='file'||type==='submit'||type==='button'||type==='image'||type==='reset')return;
      /* Hidden fields stay server-side in the checkpoint (CSRF
         tokens included); only user-editable fields ride along. */
      if(type==='hidden')return;
      fields.push({name:f.name||'',value:f.value==null?'':String(f.value),type:type,
        hollowId:idOf(f),checked:!!f.checked,
        dirty:f.getAttribute&&f.getAttribute('data-hollow-dirty')==='1'});
    });
    form.querySelectorAll('[contenteditable]').forEach(function(f){
      if(f.getAttribute('contenteditable')==='false')return;
      fields.push({name:'',value:(f.textContent||'').trim(),type:'contenteditable',
        hollowId:idOf(f),checked:false,
        dirty:f.getAttribute('data-hollow-dirty')==='1'});
    });
    var action=form.action||window.location.href;
    window.parent.postMessage({type:'hollow-submit',method:(form.method||'get').toLowerCase(),
      action:action,fields:fields,submitterId:idOf(submitter),
      target:form.getAttribute('target')||null},'*');
  }
  /* Splash/loading overlays survive serialization because the page
     JS that would dismiss them never runs in the Ghost DOM (and
     must not). Strip them generally: named splash/preloader nodes,
     and full-viewport fixed/absolute layers with no actionable
     descendants while real content exists outside them. */
  function stripSplashOverlays(){
    var named=document.querySelectorAll(
      '[id*="splash" i],[class*="splash" i],[id*="preloader" i],[class*="preloader" i],'+
      '[id*="loading-screen" i],[class*="loading-screen" i],[id*="page-loader" i],[class*="page-loader" i]');
    named.forEach(function(el){
      if(!el.querySelector('input,select,textarea,form'))el.style.display='none';
    });
    var vw=window.innerWidth||0,vh=window.innerHeight||0;
    if(!vw||!vh)return;
    var hasOutside=listActionable().length>0;
    if(!hasOutside)return;
    document.querySelectorAll('body *').forEach(function(el){
      var cs;try{cs=window.getComputedStyle(el);}catch(e){return;}
      if(cs.position!=='fixed'&&cs.position!=='absolute')return;
      var r=el.getBoundingClientRect();
      if(r.width<vw*0.9||r.height<vh*0.9)return;
      if(el.querySelector('input,select,textarea,form,button,a[href]'))return;
      if((el.textContent||'').trim().length>120)return;
      el.style.display='none';
    });
  }
  /* SSR frameworks mount the app under inline
     content-visibility:hidden and unhide it from page JS once
     hydrated (Instagram mount_0_0). That JS never runs in the
     Ghost DOM, so stripping the splash revealed a blank page.
     Unhide inline content-visibility only; class-based rules
     are the page's own layout choice and stay. */
  function unhideInlineContentVisibility(){
    document.querySelectorAll('[style*="content-visibility"]').forEach(function(el){
      if(el.style&&el.style.contentVisibility==='hidden')
        el.style.contentVisibility='visible';
    });
  }
  function init(){
    unhideInlineContentVisibility();
    stripSplashOverlays();
    applySkinIfUnstyled();
    var els=listActionable();
    els.forEach(function(el,i){
      el.setAttribute('data-hollow-id',i+1);
      var tag=el.tagName.toLowerCase();
      if(tag==='input'||tag==='select'||tag==='textarea')return;
      var r=el.getBoundingClientRect();if(r.width===0&&r.height===0)return;
      var b=document.createElement('span');
      b.textContent=i+1;b.setAttribute('data-hid',i+1);
      b.style.cssText='position:absolute;top:0;left:0;background:#0d9488;color:#fff;font:700 9px/1 monospace;padding:1px 4px;border-radius:2px;z-index:2147483647;pointer-events:none;white-space:nowrap;';
      var s=window.getComputedStyle(el);
      if(s.position==='static')el.style.position='relative';
      el.style.zIndex=el.style.zIndex||'1';el.appendChild(b);
    });
    document.addEventListener('input',function(e){
      var el=e.target;
      if(el&&el.setAttribute)el.setAttribute('data-hollow-dirty','1');
    },true);
    document.addEventListener('change',function(e){
      var el=e.target;
      if(!el||!el.setAttribute)return;
      el.setAttribute('data-hollow-dirty','1');
      /* Controls outside a form act immediately server-side.
         Inside a form they ride the atomic submit sequence. */
      if(el.form)return;
      var type=(el.type||'').toLowerCase();
      var hollowId=idOf(el);
      if(!hollowId)return;
      if(type==='checkbox'||type==='radio'||el.tagName==='SELECT'){
        window.parent.postMessage({type:'hollow-change',hollowId:hollowId,
          kind:el.tagName==='SELECT'?'select':'click',
          value:el.value==null?'':String(el.value),
          text:(el.getAttribute('aria-label')||el.name||type||'').slice(0,80)},'*');
      }
    },true);
    /* SPA login pages often render a full-height logo banner with
       the form below the fold, which reads as a stuck splash.
       If nothing actionable is in the first viewport but a form
       exists below, bring the form into view. */
    try{
      var vh2=window.innerHeight||0;
      var anyVisible=els.some(function(el){
        var r=el.getBoundingClientRect();
        return r.bottom>0&&r.top<vh2&&r.width>0&&r.height>0;
      });
      if(!anyVisible){
        var form=document.querySelector('form');
        if(form)form.scrollIntoView({block:'start'});
      }
    }catch(e){}
    document.addEventListener('click',function(e){
      var el=e.target.closest('a,button,[role="button"],[role="tab"],[role="menuitem"],[role="option"],[role="switch"],[role="checkbox"],input[type="submit"],input[type="button"],input[type="image"],input[type="reset"]');
      /* Generic clickable containers (onclick/tabindex) with no
         nested link/button: act on them server-side. Text inputs,
         selects and textareas keep native focus/typing. */
      if(!el){
        var cand=e.target.closest('[onclick],[tabindex]');
        if(cand&&!/^(INPUT|SELECT|TEXTAREA)$/.test(cand.tagName)&&
           cand.getAttribute('contenteditable')!=='true'&&
           !(cand.getAttribute('tabindex')||'').trim().startsWith('-'))el=cand;
      }
      if(!el)return;
      var type=(el.type||'').toLowerCase();
      /* Submit controls go through the form path so typed values ride along. */
      if(el.form&&(type==='submit'||type==='image'||(el.tagName==='BUTTON'&&(!type||type==='submit')))){
        e.preventDefault();gatherForm(el.form,el);return;
      }
      var hollowId=idOf(el);
      var href=el.tagName==='A'?(el.href||el.getAttribute('href')):null;
      if(!hollowId&&!href)return;
      e.preventDefault();
      window.parent.postMessage({type:'hollow-click',hollowId:hollowId,href:href,
        target:el.getAttribute('target')||null,
        newTab:!!(e.metaKey||e.ctrlKey||e.shiftKey||e.button===1),
        background:!!(e.metaKey||e.ctrlKey||e.button===1),
        text:(el.textContent||el.value||'').trim().slice(0,80)},'*');
    },true);
    /* The iframe sandbox has no allow-forms, so native submission is
       blocked: intercept submit and Enter and hand the form to the
       parent, which navigates (GET) or fills + submits (POST). */
    document.addEventListener('submit',function(e){
      e.preventDefault();gatherForm(e.target,e.submitter||null);
    },true);
    document.addEventListener('keydown',function(e){
      if(e.key!=='Enter')return;
      var el=e.target;
      if(!el||el.tagName!=='INPUT')return;
      var type=(el.type||'text').toLowerCase();
      if(type==='checkbox'||type==='radio'||type==='file'||type==='submit'||type==='button')return;
      e.preventDefault();
      if(el.form)gatherForm(el.form,null);
      else if(el.value)window.parent.postMessage({type:'hollow-search',query:el.value},'*');
    },true);
    window.addEventListener('message',function(e){
      if(!e.data)return;
      if(e.data.type==='hollow:highlight'){
        document.querySelectorAll('[data-hollow-active]').forEach(function(el){el.removeAttribute('data-hollow-active');el.style.outline='';el.style.outlineOffset='';});
        var t=listActionable()[e.data.id-1];
        if(t){t.setAttribute('data-hollow-active','1');t.style.outline='2px solid #0d9488';t.style.outlineOffset='2px';t.scrollIntoView({behavior:'smooth',block:'center'});}
      }
      if(e.data.type==='hollow:scrollTo'){
        var target=document.getElementById(e.data.hash)||document.querySelector('[name="'+e.data.hash+'"]');
        if(target)target.scrollIntoView({behavior:'smooth',block:'start'});
        else window.scrollTo({top:0,behavior:'smooth'});
      }
    });
  }
  if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',init);else init();
})();
<\/script>`;
  /* Ghost DOM is a snapshot, not a live page: page scripts must never
     run in the Mirror. Instagram/Pinterest bundles executing in a
     same-origin srcDoc iframe threw and broke the parent app
     (Application error). Strip scripts, inline handlers and
     javascript: URLs; only the hollow script below runs. */
  let result = html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, '')
    .replace(/<script\b[^>]*\/?>/gi, '')
    .replace(/\son\w+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/(href|src|action)\s*=\s*(["'])\s*javascript:[^"']*\2/gi, '$1="#"')
    .replace(/<(iframe|object|embed|frame)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<(iframe|object|embed|frame)\b[^>]*\/?>/gi, '');
  /* Skin style goes first in <head> so page stylesheets after it win any
     equal-specificity tie; base tag placement is unchanged. */
  if (/<head[^>]*>/i.test(result)) result = result.replace(/<head[^>]*>/i, m => m + style);
  else result = style + result;
  if (baseTag) {
    if (result.includes('</head>')) result = result.replace('</head>', baseTag + '</head>');
    else if (result.includes('<head>')) result = result.replace('<head>', '<head>' + baseTag);
    else result = baseTag + result;
  }
  if (result.includes('</body>')) return result.replace('</body>', script + '</body>');
  return result + script;
}

/* ─── API helpers ────────────────────────────────────────────────────────────── */

interface PerceiveResult {
  sessionId: string;
  url?: string;
  gdgMap?: string;
  domDelta?: string;
  confidence?: number;
  tier?: Tier;
  tokenEstimate?: number;
  actionableCount?: number;
  popups?: { url: string; via?: string }[];
  openedTabs?: { id?: string; url?: string }[];
}

// The Mirror must not depend on server-side session storage to render:
// Redis can be down and serverless instances do not share memory, so the
// perceive response itself is stashed in sessionStorage and rendered from
// there. SSE/polling then only enhance an already-populated UI.

/* Huge-page guards: Pinterest-class pages produce multi-MB maps and DOM
   HTML that freeze the Mirror (19MB <pre>, sessionStorage stringify,
   iframe srcDoc) in every theme. Cap at the Mirror boundary regardless
   of what the server sent; the server cap keeps actionable lines. */
const MIRROR_MAP_CAP = 60_000;
const MIRROR_DOM_CAP = 1_500_000;
function capMirrorMap(map?: string): string | undefined {
  if (!map || map.length <= MIRROR_MAP_CAP) return map;
  return map.slice(0, MIRROR_MAP_CAP) +
    `\n[Mirror truncated map at ${MIRROR_MAP_CAP} of ${map.length} chars]`;
}
function capMirrorDom(html: string | null): string | null {
  if (!html || html.length <= MIRROR_DOM_CAP) return html;
  return `<!doctype html><html><body style="font-family:monospace;padding:24px">` +
    `<h3>Page too large to mirror</h3><p>DOM HTML was ${html.length} chars ` +
    `(cap ${MIRROR_DOM_CAP}). The GDG map in the log is capped separately ` +
    `and remains usable; act via the API/MCP for this page.</p></body></html>`;
}

/* Credentials never persist client-side: strip password values
   from any HTML before it is stashed or rendered. Server already
   refuses to serialize them; this is belt and braces. */
function redactPasswords(html?: string): string | undefined {
  if (!html) return html;
  return html.replace(/<input\b[^>]*\btype\s*=\s*(["'])password\1[^>]*>/gi,
    tag => tag.replace(/\svalue\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/i, ''));
}
function stashResult(url: string, r: PerceiveResult): void {
  if ((r.gdgMap?.length ?? 0) + (r.domDelta?.length ?? 0) > 1_000_000) return;
  try {
    sessionStorage.setItem(`hollow:perceive:${r.sessionId}`,
      JSON.stringify({ url, ...r, domDelta: redactPasswords(r.domDelta) }));
  } catch { /* storage full or unavailable, SSE/polling still apply */ }
}
function redactUrlForLog(u: string): string {
  try {
    const url = new URL(u);
    for (const k of [...url.searchParams.keys()]) {
      if (/pass|token|secret|auth|otp|code/i.test(k)) url.searchParams.set(k, '[redacted]');
    }
    return url.toString();
  } catch { return u; }
}

async function callPerceive(input: string, sessionId?: string, refresh = false): Promise<PerceiveResult> {
  const url = normalizeNavInput(input) ?? input.trim();
  // Mirror renders the Ghost DOM from domDelta, which is opt-in.
  const body: Record<string, unknown> = { url, includeDomDelta: true };
  if (sessionId) body.sessionId = sessionId;
  if (refresh) body.refresh = true;
  const res = await fetch('/api/perceive', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const json = await res.json();
  if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
  const result = json as PerceiveResult;
  stashResult(result.url ?? url, result);
  return result;
}

type MirrorAction = { type: string; elementId?: number; url?: string; value?: string };
async function recoverActTimeout(sessionId: string): Promise<PerceiveResult> {
  const res = await fetch('/api/perceive', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId, reconstruct: true, includeDomDelta: true }),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((json as { error?: string }).error ?? `HTTP ${res.status}`);
  const result = json as PerceiveResult;
  if (result.sessionId) stashResult(result.url ?? '', result);
  return result;
}

async function callAct(sessionId: string, action: MirrorAction): Promise<PerceiveResult> {
  const res = await fetch('/api/act', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId, action, includeDomDelta: true }),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 504) return recoverActTimeout(sessionId);
    throw new Error((json as { error?: string }).error ?? `HTTP ${res.status}`);
  }
  const result = json as PerceiveResult;
  if (result.sessionId) stashResult(result.url ?? action.url ?? '', result);
  return result;
}

/* Atomic sequence: form fills + submit in ONE server execution.
   Sequential fill acts rebuilt the page between fields, IDs could
   drift, and the final act returned no HTML to repaint with, so
   login forms looked dead even when the server had acted. */
async function callActSequence(sessionId: string, actions: MirrorAction[]): Promise<PerceiveResult> {
  const res = await fetch('/api/act', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId, actions, includeDomDelta: true }),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 504) return recoverActTimeout(sessionId);
    throw new Error((json as { error?: string }).error ?? `HTTP ${res.status}`);
  }
  const result = json as PerceiveResult;
  if (result.sessionId) stashResult(result.url ?? '', result);
  return result;
}

/* ─── HollowMark ─────────────────────────────────────────────────────────────── */

function HollowMark({ size = 16, opacity = 1, stroke = 1.5 }: { size?: number; opacity?: number; stroke?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" style={{ opacity, flexShrink: 0, display: 'block' }}>
      <path d="M6 22 C2 15 3 7 11.5 3.5" stroke="white" strokeWidth={stroke} strokeLinecap="round" />
      <path d="M18 22 C22 15 21 7 12.5 3.5" stroke="white" strokeWidth={stroke} strokeLinecap="round" />
    </svg>
  );
}

/* ─── Wallpaper ──────────────────────────────────────────────────────────────── */

function Wallpaper({ theme }: { theme: SkinTheme }) {
  if (theme.id !== 'dark') {
    /* Themed desktop: the same CSS-gradient background as the skin, so
       the whole Mirror desktop matches the Ghost DOM backdrop. */
    return (
      <div style={{ position: 'fixed', inset: 0, zIndex: 0, background: theme.background, overflow: 'hidden' }}>
        <div style={{
          position: 'absolute', inset: 0, pointerEvents: 'none',
          backgroundImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='4' height='4'%3E%3Crect x='0' y='0' width='1' height='1' fill='%23fff' fill-opacity='0.018'/%3E%3Crect x='2' y='2' width='1' height='1' fill='%23fff' fill-opacity='0.018'/%3E%3Crect x='0' y='2' width='1' height='1' fill='%23fff' fill-opacity='0.008'/%3E%3Crect x='2' y='0' width='1' height='1' fill='%23fff' fill-opacity='0.008'/%3E%3C/svg%3E")`,
        }} />
      </div>
    );
  }
  return (
    <div style={{ position: 'fixed', inset: 0, zIndex: 0, background: '#0d0d1a', overflow: 'hidden' }}>
      {/* Dither noise */}
      <div style={{
        position: 'absolute', inset: 0, pointerEvents: 'none',
        backgroundImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='4' height='4'%3E%3Crect x='0' y='0' width='1' height='1' fill='%23fff' fill-opacity='0.018'/%3E%3Crect x='2' y='2' width='1' height='1' fill='%23fff' fill-opacity='0.018'/%3E%3Crect x='0' y='2' width='1' height='1' fill='%23fff' fill-opacity='0.008'/%3E%3Crect x='2' y='0' width='1' height='1' fill='%23fff' fill-opacity='0.008'/%3E%3C/svg%3E")`,
      }} />
      {/* Sky glow */}
      <div style={{
        position: 'absolute', inset: 0, pointerEvents: 'none',
        background: 'radial-gradient(ellipse 70% 50% at 50% 0%, rgba(15,52,96,0.5) 0%, transparent 70%)',
      }} />
      {/* Moon */}
      <div style={{
        position: 'absolute', top: 44, right: 88,
        width: 7, height: 7, borderRadius: '50%',
        background: '#ddddc8',
        boxShadow: '0 0 14px 3px rgba(220,220,200,0.25)',
      }} />
      {/* Far hills — #1a1a2e */}
      <svg style={{ position: 'absolute', bottom: 0, left: 0, width: '100%', height: '44%' }}
        viewBox="0 0 1440 390" preserveAspectRatio="none" xmlns="http://www.w3.org/2000/svg">
        <path d="M0 390 L0 210 Q80 195 160 205 Q280 218 400 195 Q520 172 640 188 Q760 204 880 180 Q1000 156 1120 170 Q1240 184 1360 168 Q1400 163 1440 165 L1440 390 Z" fill="#1a1a2e" />
      </svg>
      {/* Mid hills — #16213e */}
      <svg style={{ position: 'absolute', bottom: 0, left: 0, width: '100%', height: '35%' }}
        viewBox="0 0 1440 315" preserveAspectRatio="none" xmlns="http://www.w3.org/2000/svg">
        <path d="M0 315 L0 175 Q100 148 220 165 Q380 186 520 158 Q660 130 800 150 Q940 170 1080 145 Q1220 120 1320 138 Q1380 147 1440 140 L1440 315 Z" fill="#16213e" />
      </svg>
      {/* Near hills — #0f3460 */}
      <svg style={{ position: 'absolute', bottom: 0, left: 0, width: '100%', height: '26%' }}
        viewBox="0 0 1440 234" preserveAspectRatio="none" xmlns="http://www.w3.org/2000/svg">
        <path d="M0 234 L0 130 Q60 108 140 120 Q240 135 340 112 Q440 89 540 105 Q640 121 740 100 Q840 79 960 95 Q1080 111 1180 94 Q1300 75 1380 88 Q1420 95 1440 92 L1440 234 Z" fill="#0f3460" />
      </svg>
    </div>
  );
}

/* ─── MenuBar ────────────────────────────────────────────────────────────────── */

function MenuBar() {
  const [clock, setClock] = useState('');
  useEffect(() => {
    function tick() {
      const n = new Date();
      const days = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];
      const months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
      const h = n.getHours() % 12 || 12;
      const m = n.getMinutes().toString().padStart(2, '0');
      setClock(`${days[n.getDay()]} ${months[n.getMonth()]} ${n.getDate()}  ${h}:${m} ${n.getHours() >= 12 ? 'PM' : 'AM'}`);
    }
    tick();
    const t = setInterval(tick, 1000);
    return () => clearInterval(t);
  }, []);

  const bar: React.CSSProperties = {
    position: 'fixed', top: 0, left: 0, right: 0, height: 24, zIndex: 200,
    background: 'rgba(0,0,0,0.75)',
    backdropFilter: 'blur(20px)',
    display: 'flex', alignItems: 'center',
    padding: '0 12px',
    fontFamily: FONT, fontSize: 11, color: 'white',
    userSelect: 'none',
  };

  return (
    <div style={bar}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flex: 1 }}>
        {/* Apple mark */}
        <svg width="12" height="15" viewBox="0 0 12 15" fill="white" style={{ opacity: 0.9 }}>
          <path d="M10.8 10.2c-.3.6-.5 1.1-.9 1.6-.5.7-.9 1.1-1.3 1.1-.3 0-.7-.1-1.3-.4-.5-.2-.9-.3-1.3-.3s-.8.1-1.3.3c-.5.2-.9.4-1.2.4-.4 0-.8-.4-1.3-1.1-.5-.7-.9-1.5-1.2-2.5C1 8.4.8 7.3.8 6.2c0-1.1.2-2 .7-2.8.4-.6.9-1.1 1.6-1.4.7-.3 1.4-.5 2.1-.5.4 0 1 .1 1.7.4.6.2 1 .3 1.1.3.1 0 .6-.1 1.3-.4.6-.2 1.2-.4 1.7-.3 1.2.1 2.1.6 2.7 1.6-.5.3-.9.7-1.1 1.2-.2.5-.4 1.1-.4 1.7 0 .6.2 1.2.5 1.8.3.5.7.8 1.2 1-.1.3-.3.7-.4 1.1zM7.9 1.2C7.9 1.7 7.7 2.2 7.3 2.7c-.5.5-.9.8-1.6.7 0-.1 0-.1 0-.2 0-.5.2-1 .6-1.4.2-.2.5-.4.7-.6.3-.1.6-.2.8-.2 0 0 0 .1 0 .2z" />
        </svg>
        <span style={{ fontWeight: 700 }}>Hollow</span>
        {['File','View','Window'].map(x => (
          <span key={x} style={{ color: 'rgba(255,255,255,0.8)', cursor: 'default' }}>{x}</span>
        ))}
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
        {/* Wifi */}
        <svg width="16" height="12" viewBox="0 0 16 12" fill="none">
          <circle cx="8" cy="10.5" r="1.2" fill="white" fillOpacity="0.9" />
          <path d="M4.5 7.5 Q8 5 11.5 7.5" stroke="white" strokeOpacity="0.9" strokeWidth="1.2" strokeLinecap="round" fill="none" />
          <path d="M2 5 Q8 1.5 14 5" stroke="white" strokeOpacity="0.75" strokeWidth="1.2" strokeLinecap="round" fill="none" />
          <path d="M0 2.5 Q8 -1.5 16 2.5" stroke="white" strokeOpacity="0.5" strokeWidth="1.2" strokeLinecap="round" fill="none" />
        </svg>
        {/* Battery ~80% */}
        <svg width="23" height="12" viewBox="0 0 23 12" fill="none">
          <rect x="0.5" y="1.5" width="19" height="9" rx="2" stroke="white" strokeOpacity="0.55" strokeWidth="1" />
          <rect x="19.5" y="4" width="3" height="4" rx="1" fill="white" fillOpacity="0.45" />
          <rect x="1.5" y="2.5" width="14.5" height="7" rx="1.5" fill="white" fillOpacity="0.85" />
        </svg>
        <span style={{ letterSpacing: '0.02em', color: 'rgba(255,255,255,0.9)' }}>{clock}</span>
      </div>
    </div>
  );
}

/* ─── Dock ───────────────────────────────────────────────────────────────────── */

function Dock({ active }: { active: boolean }) {
  const [hov, setHov] = useState<number | null>(null);
  const scale = (i: number) => {
    if (hov === null) return 1;
    const d = Math.abs(i - hov);
    return d === 0 ? 1.25 : d === 1 ? 1.1 : 1;
  };

  const icons = [
    {
      label: 'Hollow', showDot: active,
      el: (
        <div style={{ width: 52, height: 52, borderRadius: 12, background: '#0a0a0a', display: 'flex', alignItems: 'center', justifyContent: 'center', boxShadow: 'inset 0 1px 0 rgba(255,255,255,0.07), 0 2px 8px rgba(0,0,0,0.6)' }}>
          <HollowMark size={30} />
        </div>
      ),
    },
    {
      label: 'Terminal', showDot: false,
      el: (
        <div style={{ width: 52, height: 52, borderRadius: 12, background: '#1c1c1e', display: 'flex', alignItems: 'center', justifyContent: 'center', boxShadow: 'inset 0 1px 0 rgba(255,255,255,0.05), 0 2px 8px rgba(0,0,0,0.6)' }}>
          <span style={{ fontFamily: FONT, fontSize: 14, color: '#00ff41', fontWeight: 500, letterSpacing: '-0.02em' }}>{'> _'}</span>
        </div>
      ),
    },
  ];

  return (
    <div style={{ position: 'fixed', bottom: 14, left: 0, right: 0, zIndex: 200, display: 'flex', justifyContent: 'center', pointerEvents: 'none' }}>
      <div style={{
        background: 'rgba(255,255,255,0.12)',
        backdropFilter: 'blur(40px)',
        border: '1px solid rgba(255,255,255,0.2)',
        borderRadius: 16,
        padding: '8px 12px',
        display: 'flex', gap: 12, alignItems: 'flex-end',
        pointerEvents: 'all',
      }}>
        {icons.map((icon, i) => (
          <div
            key={icon.label}
            onMouseEnter={() => setHov(i)}
            onMouseLeave={() => setHov(null)}
            style={{
              display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 2,
              cursor: 'default',
              transform: `scale(${scale(i)})`,
              transformOrigin: 'bottom center',
              transition: 'transform 0.12s ease',
            }}
          >
            {icon.el}
            <div style={{ height: 5, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
              {icon.showDot && <div style={{ width: 4, height: 4, borderRadius: '50%', background: 'rgba(255,255,255,0.75)' }} />}
            </div>
            <span style={{ fontFamily: FONT, fontSize: 10, color: 'rgba(255,255,255,0.65)' }}>{icon.label}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

/* ─── StartPanel ─────────────────────────────────────────────────────────────── */

function StartPanel({ onOpen }: { onOpen: (url: string) => Promise<void> }) {
  const [input, setInput] = useState('https://');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => { ref.current?.focus(); }, []);

  async function go() {
    const v = input.trim();
    if (!v || v === 'https://' || loading) return;
    setLoading(true); setError(null);
    try {
      await onOpen(v);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed');
      setLoading(false);
    }
  }

  return (
    <div style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', background: 'white', gap: 12, fontFamily: FONT }}>
      <HollowMark size={48} opacity={0.25} />
      <span style={{ fontSize: 13, color: 'rgba(0,0,0,0.2)', letterSpacing: '0.3em' }}>hollow</span>
      <div style={{ display: 'flex', width: 'min(400px, calc(100vw - 48px))', marginTop: 8 }}>
        <input
          ref={ref}
          value={input}
          onChange={e => { setInput(e.target.value); setError(null); }}
          onKeyDown={e => e.key === 'Enter' && go()}
          placeholder="enter a url…"
          disabled={loading}
          style={{
            flex: 1, height: 36, background: '#f5f5f5',
            border: `1px solid ${error ? '#f87171' : '#ddd'}`,
            borderRight: 'none', borderRadius: '6px 0 0 6px',
            padding: '0 12px', fontFamily: FONT, fontSize: 12, color: '#111', outline: 'none',
          }}
        />
        <button
          onClick={go} disabled={loading}
          style={{
            height: 36, padding: '0 18px', background: loading ? '#e5e5e5' : '#111',
            border: '1px solid #ddd', borderRadius: '0 6px 6px 0',
            fontFamily: FONT, fontSize: 11, fontWeight: 600,
            color: loading ? '#999' : 'white', cursor: loading ? 'default' : 'pointer',
          }}
        >
          {loading ? '…' : 'Go'}
        </button>
      </div>
      {error && <div style={{ fontSize: 11, color: '#ef4444', maxWidth: 400, textAlign: 'center' }}>{error}</div>}
      <div style={{ fontSize: 10, color: 'rgba(0,0,0,0.22)', textAlign: 'center', lineHeight: 1.7 }}>
        Public demo, rate limited per IP.{' '}
        <a href="https://github.com/Badgerion/hollow" target="_blank" rel="noopener noreferrer" style={{ color: 'rgba(0,0,0,0.35)' }}>
          Deploy your own
        </a>
      </div>
    </div>
  );
}

/* ─── QR Panel ───────────────────────────────────────────────────────────────── */

function QRPanel({ sessionId, onClose }: { sessionId: string | null; onClose: () => void }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [copied, setCopied] = useState(false);

  const BASE = 'https://gethollow.vercel.app';
  const connectionUrl = sessionId
    ? `${BASE}/?session=${encodeURIComponent(sessionId)}`
    : BASE;

  useEffect(() => {
    if (!canvasRef.current) return;
    import('qrcode').then(QRCode => {
      QRCode.toCanvas(canvasRef.current!, connectionUrl, {
        width: 160, margin: 1,
        color: { dark: '#e2e2e2', light: '#111113' },
      });
    });
  }, [connectionUrl]);

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(connectionUrl);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch { /* clipboard denied */ }
  }

  return (
    <>
      {/* Backdrop — click outside to close */}
      <div style={{ position: 'fixed', inset: 0, zIndex: 999 }} onClick={onClose} />

      {/* Modal */}
      <div style={{
        position: 'fixed', top: 70, right: 20, width: 320,
        background: '#111113',
        border: '1px solid rgba(255,255,255,0.12)',
        borderRadius: 10,
        boxShadow: '0 20px 60px rgba(0,0,0,0.8)',
        padding: 20,
        zIndex: 1000,
        fontFamily: FONT,
      }}>
        {/* X */}
        <button
          onClick={onClose}
          style={{ position: 'absolute', top: 10, right: 12, background: 'none', border: 'none', color: 'rgba(255,255,255,0.3)', cursor: 'pointer', fontSize: 18, lineHeight: 1, padding: 0 }}
        >×</button>

        {/* QR code */}
        <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 8, marginBottom: 14 }}>
          <canvas ref={canvasRef} style={{ borderRadius: 4 }} />
          {!sessionId && (
            <div style={{ fontSize: 11, color: 'rgba(255,255,255,0.35)', textAlign: 'center', lineHeight: 1.5, padding: '0 8px' }}>
              Load a page first to get a session URL
            </div>
          )}
          <div style={{ fontSize: 10, color: 'rgba(255,255,255,0.4)', textAlign: 'center' }}>
            Scan to connect any AI
          </div>
        </div>

        {/* Divider */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 14 }}>
          <div style={{ flex: 1, height: 1, background: 'rgba(255,255,255,0.06)' }} />
          <span style={{ fontSize: 10, color: 'rgba(255,255,255,0.25)' }}>or</span>
          <div style={{ flex: 1, height: 1, background: 'rgba(255,255,255,0.06)' }} />
        </div>

        {/* Session URL */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <div style={{ fontSize: 9, color: 'rgba(255,255,255,0.3)', letterSpacing: '0.15em' }}>SESSION URL</div>
          <div
            title={connectionUrl}
            style={{
              background: '#0a0a0b',
              border: '1px solid rgba(255,255,255,0.08)',
              borderRadius: 6,
              padding: '8px 12px',
              fontSize: 10,
              color: '#00d4a4',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
          >{connectionUrl}</div>
          <button
            onClick={handleCopy}
            style={{
              width: '100%', padding: '7px 0',
              background: copied ? 'rgba(0,212,164,0.12)' : 'rgba(255,255,255,0.06)',
              border: `1px solid ${copied ? 'rgba(0,212,164,0.3)' : 'rgba(255,255,255,0.1)'}`,
              borderRadius: 6, fontSize: 11, cursor: 'pointer',
              color: copied ? '#00d4a4' : 'rgba(255,255,255,0.6)',
              fontFamily: FONT,
              transition: 'background 0.15s, color 0.15s, border-color 0.15s',
            }}
          >{copied ? 'Copied ✓' : 'Copy URL'}</button>
        </div>

        {/* Open connection page */}
        <a
          href={connectionUrl}
          target="_blank"
          rel="noopener noreferrer"
          style={{
            display: 'block', textAlign: 'center',
            marginTop: 10, padding: '8px 0',
            background: '#00d4a4', borderRadius: 6,
            fontSize: 11, fontWeight: 600,
            color: '#000', textDecoration: 'none',
            fontFamily: FONT, letterSpacing: '0.02em',
          }}
        >Open connection page ↗</a>

        {/* Hint */}
        <div style={{ marginTop: 10, fontSize: 9, color: 'rgba(255,255,255,0.25)', textAlign: 'center', lineHeight: 1.7 }}>
          Paste the session URL or scan the QR<br />into Claude, GPT, or Gemini
        </div>
      </div>
    </>
  );
}

/* ─── Log row ────────────────────────────────────────────────────────────────── */

function LogRow({ entry, expanded, onToggle }: { entry: LogEntry; expanded: boolean; onToggle: () => void }) {
  const hasGdg = !!entry.gdgMap;
  const c = TAG_STYLE[entry.tag];
  return (
    <div style={{ borderBottom: '1px solid rgba(255,255,255,0.04)' }}>
      <div
        onClick={hasGdg ? onToggle : undefined}
        style={{ display: 'flex', alignItems: 'flex-start', gap: 6, padding: '3px 12px', cursor: hasGdg ? 'pointer' : 'default', fontFamily: FONT, fontSize: 10, lineHeight: 1.6 }}
      >
        <span style={{ color: 'rgba(255,255,255,0.25)', flexShrink: 0, paddingTop: 1, fontSize: 9 }}>{fmtTime(entry.timestamp)}</span>
        <span style={{ display: 'inline-block', padding: '0 5px', borderRadius: 3, fontSize: 9, fontWeight: 700, letterSpacing: '0.06em', lineHeight: '15px', color: c.text, background: c.bg, flexShrink: 0, minWidth: 30, textAlign: 'center' }}>{entry.tag}</span>
        <span style={{ color: 'rgba(255,255,255,0.72)', flex: 1, wordBreak: 'break-word' }}>{entry.message}</span>
        {hasGdg && <span style={{ color: '#00d4a4', flexShrink: 0, paddingTop: 1, fontSize: 9 }}>{expanded ? '▼' : '▶'} MAP</span>}
        {entry.confidence !== undefined && <span style={{ color: confColor(entry.confidence), flexShrink: 0, paddingTop: 1, fontSize: 9, fontWeight: 700 }}>{entry.confidence.toFixed(2)}</span>}
      </div>
      {hasGdg && expanded && (
        <pre style={{ margin: '0 12px 6px', padding: '8px 12px', background: 'rgba(0,212,164,0.05)', border: '1px solid rgba(0,212,164,0.15)', borderRadius: 4, fontSize: 9, lineHeight: 1.6, color: '#00d4a4', overflowX: 'auto', whiteSpace: 'pre', fontFamily: FONT }}>
          {entry.gdgMap}
        </pre>
      )}
    </div>
  );
}

/* ─── Main component ─────────────────────────────────────────────────────────── */

export function MatrixMirror({ sessionId: initialSessionId }: { sessionId: string | null }) {

  /* Tabs: each tab owns a hollow session and a snapshot of its view.
     The state below is the active tab's view; switching tabs saves it
     into the tab snapshot (sync effect) and loads the target's. */
  const [tabs, setTabs] = useState<MirrorTab[]>([]);
  const [activeTabId, setActiveTabId] = useState<string | null>(null);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(initialSessionId);
  const sessionId = activeSessionId;

  /* Session state (active tab view) */
  const [status, setStatus] = useState<ConnStatus>('disconnected');
  const [currentUrl, setCurrentUrl] = useState('—');
  const [confidence, setConfidence] = useState<number | null>(null);
  const [tier, setTier] = useState<Tier | null>(null);
  const [log, setLog] = useState<LogEntry[]>([]);
  const [expandedIds, setExpandedIds] = useState<Set<string>>(new Set());
  const [domHtml, setDomHtmlRaw] = useState<string | null>(null);
  const setDomHtml = useCallback((html: string | null) => setDomHtmlRaw(capMirrorDom(html)), []);
  const [activeId, setActiveId] = useState<number | null>(null);
  const [openingTab, setOpeningTab] = useState(false);
  const [intervention, setIntervention] = useState('');
  const [staged, setStaged] = useState<string | null>(null);

  /* UI state */
  const [showLog, setShowLog] = useState(false);
  const [showQR, setShowQR] = useState(false);
  const [themeId, setThemeId] = useState<SkinThemeId>('dark');
  const [navInput, setNavInput] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [navError, setNavError] = useState<string | null>(null);
  const [history, setHistory] = useState<NavHistory>(emptyHistory);
  const [hovTl, setHovTl] = useState(false);
  const [winPos, setWinPos] = useState({ x: 0, y: 0 });

  const logRef = useRef<HTMLDivElement>(null);
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const busyRef = useRef(false);
  const navFocusedRef = useRef(false);
  const historyRef = useRef<NavHistory>(emptyHistory);
  const currentUrlRef = useRef('—');
  const tabsRef = useRef<MirrorTab[]>([]);
  const activeTabIdRef = useRef<string | null>(null);
  const activeSessionRef = useRef<string | null>(initialSessionId);
  const openingTabRef = useRef(false);
  const dragRef = useRef<{ sx: number; sy: number; ix: number; iy: number } | null>(null);

  /* Drag */
  function onTitleDown(e: React.MouseEvent) {
    if ((e.target as HTMLElement).closest('button')) return;
    dragRef.current = { sx: e.clientX, sy: e.clientY, ix: winPos.x, iy: winPos.y };
    const move = (ev: MouseEvent) => {
      if (!dragRef.current) return;
      setWinPos({ x: dragRef.current.ix + ev.clientX - dragRef.current.sx, y: dragRef.current.iy + ev.clientY - dragRef.current.sy });
    };
    const up = () => { dragRef.current = null; window.removeEventListener('mousemove', move); window.removeEventListener('mouseup', up); };
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
  }

  const addEntry = useCallback((entry: Omit<LogEntry, 'id'>) => {
    const capped = { ...entry, gdgMap: capMirrorMap(entry.gdgMap) };
    setLog(prev => {
      if (capped.dedupKey && prev.some(e => e.dedupKey === capped.dedupKey)) return prev;
      return [...prev.slice(-199), { id: uid(), ...capped }];
    });
  }, []);

  const recordHistory = useCallback((url: string) => {
    historyRef.current = pushHistory(historyRef.current, url);
    setHistory(historyRef.current);
  }, []);

  /* Keep refs in step so async completions can tell which tab they
     belong to even after the user has switched away. */
  useEffect(() => { tabsRef.current = tabs; }, [tabs]);
  useEffect(() => { activeTabIdRef.current = activeTabId; }, [activeTabId]);
  useEffect(() => { activeSessionRef.current = sessionId; }, [sessionId]);

  /* Snapshot the active view into its tab on every change, so switching
     away and back restores URL, history, ghost DOM, confidence, tier. */
  useEffect(() => {
    if (!activeTabId) return;
    setTabs(prev => updateTab(prev, activeTabId, {
      url: currentUrl === '—' ? '' : currentUrl,
      history, domHtml, confidence, tier,
    }));
  }, [activeTabId, currentUrl, history, domHtml, confidence, tier]);

  /* Persist tab list (own sessions only) so tabs survive a reload. */
  useEffect(() => {
    if (!tabs.length) return;
    try {
      sessionStorage.setItem('hollow:mirror-tabs', JSON.stringify(storeTabs(tabs)));
      if (activeTabId) sessionStorage.setItem('hollow:mirror-active-tab', activeTabId);
    } catch { /* storage unavailable */ }
  }, [tabs, activeTabId]);

  /* Load a tab snapshot into the active view. */
  const loadTabView = useCallback((tab: MirrorTab) => {
    let dom = tab.domHtml;
    let url = tab.url;
    let conf = tab.confidence;
    let tr = tab.tier as Tier | null;
    if (!dom) {
      try {
        const raw = sessionStorage.getItem(`hollow:perceive:${tab.sessionId}`);
        if (raw && raw.length > 1_000_000) {
          /* Pre-cap Pinterest-class stash: parsing it re-crashes load. */
          sessionStorage.removeItem(`hollow:perceive:${tab.sessionId}`);
        } else if (raw) {
          const stashed = JSON.parse(raw) as { url: string } & PerceiveResult;
          dom = stashed.domDelta ?? null;
          url = stashed.url || url;
          conf = stashed.confidence ?? conf;
          tr = stashed.tier ?? tr;
        }
      } catch { /* ignore */ }
    }
    setDomHtml(dom);
    setCurrentUrl(url || '—');
    currentUrlRef.current = url || '—';
    setNavInput(url || '');
    setConfidence(conf);
    setTier(tr);
    historyRef.current = tab.history.entries.length
      ? tab.history
      : (url ? pushHistory(emptyHistory, url) : emptyHistory);
    setHistory(historyRef.current);
    setActiveId(null);
    setNavError(null);
    setIntervention('');
    setStaged(null);
    return { dom, url };
  }, []);

  const switchTab = useCallback((tab: MirrorTab) => {
    if (tab.id === activeTabIdRef.current) return;
    activeTabIdRef.current = tab.id;
    activeSessionRef.current = tab.sessionId;
    setActiveTabId(tab.id);
    setActiveSessionId(tab.sessionId);
    setStatus('connecting');
    const { dom, url } = loadTabView(tab);
    try {
      window.history.replaceState(null, '', `/mirror?session=${encodeURIComponent(tab.sessionId)}`);
    } catch { /* ignore */ }
    addEntry({ tag: 'SYS', message: `Switched to tab: ${url || tab.sessionId}`, timestamp: new Date().toISOString() });
    /* No snapshot and no stash (restored tab): perceive its URL in its
       own session to repaint. Guarded so a late result for a tab the
       user already left only updates that tab's snapshot. */
    if (!dom && url) {
      const tabId = tab.id;
      callPerceive(url, tab.sessionId).then(r => {
        setTabs(prev => updateTab(prev, tabId, {
          url: r.url || url, domHtml: capMirrorDom(r.domDelta ?? null),
          confidence: r.confidence ?? null, tier: r.tier ?? null,
        }));
        if (activeTabIdRef.current === tabId) {
          if (r.domDelta) setDomHtml(capMirrorDom(redactPasswords(r.domDelta) ?? null));
          if (r.confidence != null) setConfidence(r.confidence);
          if (r.tier) setTier(r.tier);
          setStatus('connected');
        }
      }).catch(e => {
        if (activeTabIdRef.current === tabId) {
          setNavError(`Could not load tab: ${e instanceof Error ? e.message : String(e)}`);
        }
      });
    }
  }, [addEntry, loadTabView]);

  /* Open a URL as a new in-Mirror tab with its own session. Foreground
     by default; cmd/ctrl-click and pop-ups open in the background. */
  const openTab = useCallback(async (url: string, opts: { background?: boolean } = {}): Promise<MirrorTab> => {
    const r = await callPerceive(url);
    const finalUrl = r.url || url;
    const tab: MirrorTab = {
      ...makeTab(uid(), r.sessionId, finalUrl),
      history: pushHistory(emptyHistory, finalUrl),
      domHtml: capMirrorDom(r.domDelta ?? null),
      confidence: r.confidence ?? null,
      tier: r.tier ?? null,
    };
    const existing = tabsRef.current.find(t => t.sessionId === tab.sessionId);
    setTabs(prev => upsertTab(prev, tab));
    const effective = existing ? { ...tab, id: existing.id } : tab;
    addEntry({ tag: 'SYS', message: `Opened tab: ${finalUrl}`, timestamp: new Date().toISOString() });
    if (!opts.background) {
      /* switchTab early-returns for the active tab; a fresh tab is
         never active yet, but its snapshot is in `effective`. */
      activeTabIdRef.current = null;
      switchTab(effective);
    }
    return effective;
  }, [addEntry, switchTab]);

  /* Pop-ups reported by act (window.open / target=_blank server-side)
     become background Mirror tabs instead of being dropped. */
  const openPopupTabs = useCallback((r: PerceiveResult) => {
    for (const p of r.popups ?? []) {
      if (p.url) openTab(p.url, { background: true }).catch(() => { /* logged by caller paths */ });
    }
    for (const t of r.openedTabs ?? []) {
      if (!t.id || tabsRef.current.some(x => x.sessionId === t.id)) continue;
      setTabs(prev => upsertTab(prev, makeTab(uid(), t.id as string, t.url ?? '')));
    }
  }, [openTab]);

  /* Render a perceive/act result into the tab it belongs to. If the
     user switched away while it was in flight, only that tab's
     snapshot updates; the visible tab is never repainted by another
     tab's result. */
  const applyResult = useCallback((url: string, r: PerceiveResult, tabId?: string | null, historyIndex?: number) => {
    const targetId = tabId ?? activeTabIdRef.current;
    const isActive = targetId !== null && targetId === activeTabIdRef.current;
    const finalUrl = r.url || url;
    const baseHistory = isActive
      ? historyRef.current
      : (tabsRef.current.find(t => t.id === targetId)?.history ?? emptyHistory);
    const indexed = historyIndex !== undefined ? { ...baseHistory, index: historyIndex } : baseHistory;
    const nextHistory = finalUrl ? pushHistory(indexed, finalUrl) : indexed;
    if (targetId) {
      setTabs(prev => updateTab(prev, targetId, {
        ...(finalUrl ? { url: finalUrl } : {}),
        ...(r.domDelta ? { domHtml: capMirrorDom(redactPasswords(r.domDelta) ?? null) } : {}),
        ...(r.confidence != null ? { confidence: r.confidence } : {}),
        ...(r.tier ? { tier: r.tier } : {}),
        history: nextHistory,
      }));
    }
    if (isActive || targetId === null) {
      if (r.domDelta) setDomHtml(capMirrorDom(redactPasswords(r.domDelta) ?? null));
      if (finalUrl) {
        setCurrentUrl(finalUrl);
        currentUrlRef.current = finalUrl;
        if (!navFocusedRef.current) setNavInput(finalUrl);
      }
      historyRef.current = nextHistory;
      setHistory(nextHistory);
      if (r.confidence != null) setConfidence(r.confidence);
      if (r.tier) setTier(r.tier);
      setStatus('connected');
    }
    if (r.gdgMap) {
      addEntry({
        tag: 'GDG',
        message: `Map generated. ${r.tokenEstimate ?? '?'} tokens. Confidence: ${r.confidence?.toFixed(2) ?? '?'}. Tier: ${r.tier ?? '?'}.`,
        timestamp: new Date().toISOString(),
        gdgMap: r.gdgMap, confidence: r.confidence, tier: r.tier,
        dedupKey: `gdg:${r.gdgMap.slice(0, 64)}`,
      });
    }
    openPopupTabs(r);
  }, [addEntry, openPopupTabs]);

  /* Mount: restore persisted tabs, ensure the URL session has a tab and
     is active, or auto-start the default page as the first tab. No
     full-page reloads: tabs live in this component. */
  const mountedRef = useRef(false);
  useEffect(() => {
    if (mountedRef.current) return;
    mountedRef.current = true;
    let restored: MirrorTab[] = [];
    let restoredActive: string | null = null;
    try {
      for (let i = sessionStorage.length - 1; i >= 0; i--) {
        const k = sessionStorage.key(i);
        if (k?.startsWith('hollow:perceive:') &&
            (sessionStorage.getItem(k)?.length ?? 0) > 1_000_000) {
          sessionStorage.removeItem(k);
        }
      }
      restored = parseStoredTabs(sessionStorage.getItem('hollow:mirror-tabs'));
      restoredActive = sessionStorage.getItem('hollow:mirror-active-tab');
    } catch { /* ignore */ }

    if (initialSessionId) {
      const existing = restored.find(t => t.sessionId === initialSessionId);
      const mine = existing ?? makeTab(uid(), initialSessionId);
      const all = upsertTab(restored, mine);
      setTabs(all);
      tabsRef.current = all;
      activeTabIdRef.current = null;
      switchTab(all.find(t => t.sessionId === initialSessionId) ?? mine);
      return;
    }
    if (restored.length) {
      setTabs(restored);
      tabsRef.current = restored;
      const active = restored.find(t => t.id === restoredActive) ?? restored[restored.length - 1];
      activeTabIdRef.current = null;
      switchTab(active);
      return;
    }
    openTab(DEFAULT_URL).catch((e) => {
      setNavError(`Default page failed to load: ${e instanceof Error ? e.message : String(e)}. Enter an address below.`);
    });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /* Skin theme: restore the saved pick after mount (localStorage is
     client-only, and starting from dark avoids a hydration mismatch) */
  useEffect(() => {
    try {
      const saved = localStorage.getItem(THEME_STORAGE_KEY);
      if (saved && SKIN_THEMES.some(t => t.id === saved)) setThemeId(saved as SkinThemeId);
    } catch { /* storage unavailable, dark it is */ }
  }, []);

  function pickTheme(id: SkinThemeId) {
    setThemeId(id);
    try { localStorage.setItem(THEME_STORAGE_KEY, id); } catch { /* ignore */ }
  }

  /* Auto-scroll log */
  useEffect(() => { const el = logRef.current; if (el) el.scrollTop = el.scrollHeight; }, [log]);

  /* Address bar mirrors the current URL unless the user is editing it */
  useEffect(() => {
    currentUrlRef.current = currentUrl;
    if (currentUrl !== '—' && !navFocusedRef.current) setNavInput(currentUrl);
  }, [currentUrl]);

  /* Highlight iframe element */
  useEffect(() => {
    if (activeId === null || !iframeRef.current) return;
    const t = setTimeout(() => { iframeRef.current?.contentWindow?.postMessage({ type: 'hollow:highlight', id: activeId }, '*'); }, 300);
    return () => clearTimeout(t);
  }, [activeId]);


  /* Central navigation: every path (address bar, link click, form,
     back/forward, refresh) goes through here so loading, errors,
     history and the address bar stay consistent. Results are applied
     directly; SSE is only for agent-driven changes. */
  const navigateTo = useCallback(async (
    target: string,
    opts: { refresh?: boolean; historyIndex?: number; label?: string } = {},
  ): Promise<boolean> => {
    if (!sessionId || busyRef.current) return false;
    const originTabId = activeTabIdRef.current;
    const originSessionId = sessionId;
    busyRef.current = true;
    setBusy(opts.label ?? target);
    setNavError(null);
    try {
      const r = await callPerceive(target, originSessionId, opts.refresh);
      applyResult(target, r, originTabId, opts.historyIndex);
      return true;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setNavError(`Could not load ${target}: ${msg}`);
      addEntry({ tag: 'ERR', message: `Navigate failed: ${msg}`, timestamp: new Date().toISOString() });
      return false;
    } finally {
      busyRef.current = false;
      setBusy(null);
    }
  }, [sessionId, applyResult, addEntry]);

  /* Ghost DOM click / form / search interception */
  useEffect(() => {
    if (!sessionId) return;
    const handler = async (e: MessageEvent) => {
      if (e.source !== iframeRef.current?.contentWindow) return;
      const data = e.data as { type?: string } | null;
      if (!data?.type?.startsWith('hollow-')) return;

      if (data.type === 'hollow-search') {
        const q = (data as { query: string }).query;
        await navigateTo(normalizeNavInput(q) ?? q, { label: `Searching "${q}"` });
        return;
      }

      if (data.type === 'hollow-change') {
        const { hollowId, kind, value, text } = data as {
          hollowId: number; kind: 'click' | 'select'; value: string; text: string;
        };
        if (busyRef.current) { setNavError('Still working on the last action, try again in a moment.'); return; }
        busyRef.current = true;
        setBusy(text ? `Updating "${text}"` : 'Updating control');
        setNavError(null);
        try {
          const r = await callAct(sessionId, kind === 'select'
            ? { type: 'select', elementId: hollowId, value }
            : { type: 'click', elementId: hollowId });
          applyResult(currentUrlRef.current !== '—' ? currentUrlRef.current : '', r, activeTabIdRef.current);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          setNavError(`Control update failed: ${msg}`);
        } finally {
          busyRef.current = false;
          setBusy(null);
        }
        return;
      }

      if (data.type === 'hollow-submit') {
        const { method, action, fields, submitterId } = data as {
          method: string; action: string;
          fields: { name: string; value: string; type: string; hollowId: number | null; checked?: boolean; dirty?: boolean }[];
          submitterId: number | null;
        };
        const actionUrl = resolveHref(action, currentUrlRef.current) ?? action;
        if (method === 'get') {
          const url = new URL(actionUrl);
          url.search = '';
          for (const f of fields) {
            if (!f.name) continue;
            if ((f.type === 'checkbox' || f.type === 'radio') && !f.checked) continue;
            url.searchParams.append(f.name, f.value);
          }
          addEntry({ tag: 'SYS', message: `Form GET \u2192 ${redactUrlForLog(url.toString())}`, timestamp: new Date().toISOString() });
          await navigateTo(url.toString(), { label: 'Submitting form' });
          return;
        }
        if (busyRef.current) { setNavError('Still working on the last action, try again in a moment.'); return; }
        busyRef.current = true;
        setBusy('Submitting form');
        setNavError(null);
        try {
          /* One atomic sequence in the server session: fills, dirty
             toggles, then submit. Hidden/CSRF fields never leave
             the checkpoint; passwords are sent once to /api/act
             and never logged or stashed. */
          const actions: MirrorAction[] = [];
          for (const f of fields) {
            if (!f.hollowId) continue;
            if (f.type === 'checkbox' || f.type === 'radio') {
              if (f.dirty) actions.push({ type: 'click', elementId: f.hollowId });
            } else if (f.type === 'select-one' || f.type === 'select-multiple') {
              actions.push({ type: 'select', elementId: f.hollowId, value: f.value });
            } else {
              actions.push({ type: 'fill', elementId: f.hollowId, value: f.value });
            }
          }
          const submitId = submitterId
            ?? fields.find(f => f.hollowId)?.hollowId ?? null;
          if (submitId) actions.push({ type: 'submit', elementId: submitId });
          if (!actions.length) {
            setNavError('Form has no controls hollow can press.');
          } else {
            const result = await callActSequence(sessionId, actions);
            applyResult(actionUrl, result, activeTabIdRef.current);
            addEntry({ tag: 'ACT', message: `Form submitted in session \u2192 ${redactUrlForLog(result.url ?? actionUrl)}`, timestamp: new Date().toISOString() });
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          setNavError(`Form submit failed: ${msg}`);
          addEntry({ tag: 'ERR', message: `Form submit failed: ${msg}`, timestamp: new Date().toISOString() });
        } finally {
          busyRef.current = false;
          setBusy(null);
        }
        return;
      }

      if (data.type !== 'hollow-click') return;
      const { hollowId, href, target, newTab, background, text } = data as {
        hollowId: number | null; href: string | null;
        target: string | null; newTab: boolean; background?: boolean; text: string;
      };
      const base = currentUrlRef.current !== '—' ? currentUrlRef.current : null;
      const abs = resolveHref(href, base);
      if (href && href.trim().startsWith('#')) {
        iframeRef.current?.contentWindow?.postMessage(
          { type: 'hollow:scrollTo', hash: href.trim().slice(1) }, '*');
        return;
      }
      if (abs) {
        if (newTab || target === '_blank') {
          /* In-Mirror tab, not a new browser window: cmd/ctrl/middle
             click opens in the background, target=_blank foreground. */
          try {
            await openTab(abs, { background: !!background });
          } catch (err) {
            setNavError(`Could not open ${abs}: ${err instanceof Error ? err.message : String(err)}`);
          }
          return;
        }
        addEntry({ tag: 'SYS', message: `Ghost nav → ${abs}`, timestamp: new Date().toISOString() });
        await navigateTo(abs, { label: text ? `Opening "${text}"` : abs });
        return;
      }
      if (hollowId && busyRef.current) {
        setNavError('Still working on the last action, try again in a moment.');
      } else if (hollowId) {
        busyRef.current = true;
        setBusy(text ? `Clicking "${text}"` : `Clicking #${hollowId}`);
        setNavError(null);
        addEntry({ tag: 'ACT', message: `Ghost click → #${hollowId}${text ? ` "${text}"` : ''}`, timestamp: new Date().toISOString() });
        try {
          const r = await callAct(sessionId, { type: 'click', elementId: hollowId });
          applyResult(base ?? '', r, activeTabIdRef.current);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          setNavError(`Click failed: ${msg}`);
          addEntry({ tag: 'ERR', message: `Click failed: ${msg}`, timestamp: new Date().toISOString() });
        } finally {
          busyRef.current = false;
          setBusy(null);
        }
      }
    };
    window.addEventListener('message', handler);
    return () => window.removeEventListener('message', handler);
  }, [sessionId, navigateTo, applyResult, addEntry, openTab]);

  /* SSE + polling fallback */
  useEffect(() => {
    if (!sessionId) return;
    setStatus('connecting');
    addEntry({ tag: 'SYS', message: `Connecting to ${sessionId}…`, timestamp: new Date().toISOString() });

    let hasData = false;
    let pollInterval: ReturnType<typeof setInterval> | null = null;
    let lastUpdatedAt = 0;
    let sseDropLogged = false;
    let pollingFoundLogged = false;
    const isCurrent = () => activeSessionRef.current === sessionId;

    const stopPolling = () => { if (pollInterval) { clearInterval(pollInterval); pollInterval = null; } };

    const startPolling = () => {
      if (pollInterval) return;
      setStatus('polling');
      addEntry({ tag: 'SYS', message: 'SSE unavailable — switching to 2s polling.', timestamp: new Date().toISOString() });
      pollInterval = setInterval(async () => {
        try {
          const res = await fetch(`/api/session/${sessionId}`);
          if (!res.ok) return;
          const d = await res.json();
          if (!isCurrent()) return;
          if (d.updatedAt === lastUpdatedAt) return;
          if (!pollingFoundLogged) { pollingFoundLogged = true; addEntry({ tag: 'SYS', message: 'Session found. Polling active.', timestamp: new Date().toISOString() }); }
          lastUpdatedAt = d.updatedAt;
          if (d.html) setDomHtml(d.html);
          if (d.url) { setCurrentUrl(d.url); recordHistory(d.url); }
          if (d.confidence != null) setConfidence(d.confidence);
          if (d.tier) setTier(d.tier as Tier);
          if (d.gdgMap) {
            addEntry({
              tag: 'GDG',
              message: `Map updated (step ${d.stepCount}). ${d.tokenEstimate ?? '?'} tokens. Confidence: ${d.confidence?.toFixed(2) ?? '?'}. Tier: ${d.tier ?? '?'}.`,
              timestamp: new Date().toISOString(),
              gdgMap: d.gdgMap, confidence: d.confidence, tier: d.tier as Tier,
              dedupKey: `gdg:${(d.gdgMap as string).slice(0, 64)}`,
            });
          }
        } catch { /* retry */ }
      }, 2000);
    };

    const watchdog = setTimeout(startPolling, 10_000);
    const sse = new EventSource(`/api/stream/${sessionId}`);

    sse.addEventListener('connect', (e: MessageEvent) => {
      if (!isCurrent()) return;
      const d = JSON.parse(e.data); setStatus('connected');
      addEntry({ tag: 'SYS', message: d.message ?? 'Stream connected.', timestamp: new Date().toISOString() });
    });
    sse.addEventListener('log_entry', (e: MessageEvent) => {
      if (!isCurrent()) return;
      const d = JSON.parse(e.data);
      if (d.tag === 'GDG') return;
      if (typeof d.message === 'string' && /session not found/i.test(d.message)) return;
      addEntry({ tag: d.tag as LogTag, message: d.message, timestamp: d.timestamp ?? new Date().toISOString() });
      if (d.tag === 'ACT' && d.elementId !== undefined) setActiveId(d.elementId as number);
    });
    sse.addEventListener('gdg_map', (e: MessageEvent) => {
      if (!isCurrent()) return;
      clearTimeout(watchdog); stopPolling(); hasData = true;
      const d = JSON.parse(e.data);
      if (d.confidence !== undefined) setConfidence(d.confidence);
      if (d.tier) setTier(d.tier as Tier);
      addEntry({
        tag: 'GDG',
        message: `Map generated. ${d.tokenEstimate ?? '?'} tokens. Confidence: ${d.confidence?.toFixed(2) ?? '?'}. Tier: ${d.tier ?? '?'}.`,
        timestamp: d.timestamp ?? new Date().toISOString(),
        gdgMap: d.map, confidence: d.confidence, tier: d.tier as Tier,
        dedupKey: `gdg:${(d.map ?? '').slice(0, 64)}`,
      });
    });
    sse.addEventListener('confidence', (e: MessageEvent) => {
      if (!isCurrent()) return;
      const d = JSON.parse(e.data); setConfidence(d.score); setTier(d.tier as Tier);
    });
    sse.addEventListener('dom_delta', (e: MessageEvent) => {
      if (!isCurrent()) return;
      clearTimeout(watchdog); stopPolling(); hasData = true; setStatus('connected');
      const d = JSON.parse(e.data); setDomHtml(d.html); if (d.url) { setCurrentUrl(d.url); recordHistory(d.url); }
    });
    sse.addEventListener('tier', (e: MessageEvent) => { const d = JSON.parse(e.data); setTier(d.tier as Tier); });
    sse.addEventListener('js_errors', (e: MessageEvent) => {
      if (!isCurrent()) return;
      const d = JSON.parse(e.data);
      if (Array.isArray(d.errors)) {
        for (const err of d.errors) addEntry({ tag: 'WARN', message: `${err.type}: ${err.message}`, timestamp: new Date().toISOString() });
      }
    });
    sse.addEventListener('reconnect', () => {
      if (!isCurrent()) return;
      if (!pollInterval) setStatus('connecting');
      addEntry({ tag: 'SYS', message: 'Stream cycling — reconnecting…', timestamp: new Date().toISOString() });
    });
    sse.onerror = () => {
      if (!isCurrent()) return;
      if (!hasData) { clearTimeout(watchdog); startPolling(); }
      else {
        setStatus('error');
        if (!sseDropLogged) {
          sseDropLogged = true;
          addEntry({ tag: 'SYS', message: 'SSE stream ended. Polling active.', timestamp: new Date().toISOString() });
        }
      }
    };
    return () => { clearTimeout(watchdog); stopPolling(); sse.close(); };
  }, [sessionId, addEntry, recordHistory]);

  /* Handlers */
  async function handleNavigate() {
    const target = normalizeNavInput(navInput);
    if (!target || busy) return;
    navFocusedRef.current = false;
    addEntry({ tag: 'SYS', message: `Navigating to: ${target}`, timestamp: new Date().toISOString() });
    await navigateTo(target);
  }

  async function handleRefresh() {
    if (!sessionId || currentUrl === '—' || busy) return;
    addEntry({ tag: 'SYS', message: `Refreshing: ${currentUrl}`, timestamp: new Date().toISOString() });
    await navigateTo(currentUrl, { refresh: true, label: 'Refreshing' });
  }

  async function handleBack() {
    const target = backTarget(historyRef.current);
    if (!target || busy) return;
    await navigateTo(target, { historyIndex: historyRef.current.index - 1, label: 'Going back' });
  }

  async function handleForward() {
    const target = forwardTarget(historyRef.current);
    if (!target || busy) return;
    await navigateTo(target, { historyIndex: historyRef.current.index + 1, label: 'Going forward' });
  }

  async function handleNewTab() {
    if (openingTabRef.current) return;
    openingTabRef.current = true;
    setOpeningTab(true);
    setNavError(null);
    try {
      await openTab(DEFAULT_URL);
    } catch (e) {
      setNavError(`New tab failed: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      openingTabRef.current = false;
      setOpeningTab(false);
    }
  }

  async function handleCloseTab(tab: MirrorTab) {
    const { tabs: next, activeId: nextActiveId } = closeTab(tabsRef.current, activeTabIdRef.current, tab.id);
    addEntry({ tag: 'SYS', message: `Closed tab: ${tab.url || tab.sessionId}`, timestamp: new Date().toISOString() });
    if (!next.length) {
      /* Closing the last tab opens a fresh default tab, browser-style
         the window itself stays. */
      setTabs([]);
      tabsRef.current = [];
      try {
        await openTab(DEFAULT_URL);
      } catch (e) {
        setActiveTabId(null);
        setActiveSessionId(null);
        activeTabIdRef.current = null;
        activeSessionRef.current = null;
        setNavError(`New tab failed: ${e instanceof Error ? e.message : String(e)}`);
      }
      return;
    }
    setTabs(next);
    tabsRef.current = next;
    if (nextActiveId && nextActiveId !== activeTabIdRef.current) {
      const target = next.find(t => t.id === nextActiveId);
      if (target) switchTab(target);
    }
  }

  function submitIntervention() {
    const text = intervention.trim(); if (!text || !sessionId) return;
    setStaged(text); setIntervention('');
    addEntry({ tag: 'SYS', message: `Intervention staged: "${text}"`, timestamp: new Date().toISOString() });
    fetch('/api/stage-intervention', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId, text }) }).catch(() => {});
  }

  function toggleExpand(id: string) {
    setExpandedIds(prev => { const n = new Set(prev); n.has(id) ? n.delete(id) : n.add(id); return n; });
  }

  /* Derived */
  const isLive = status === 'connected' || status === 'polling';
  const ts = tier ? (TIER_STYLE[tier] ?? TIER_STYLE.partial) : null;
  const theme = themeById(themeId);
  const iframeContent = domHtml ? injectHollowScript(domHtml, currentUrl !== '—' ? currentUrl : undefined, theme) : null;

  /* Pill style */
  const pill: React.CSSProperties = {
    fontFamily: FONT, fontSize: 10, fontWeight: 700, letterSpacing: '0.08em',
    textTransform: 'uppercase', padding: '2px 8px', borderRadius: 4, flexShrink: 0,
  };

  /* Button base */
  const tbBtn: React.CSSProperties = {
    height: 20, padding: '0 8px',
    background: 'rgba(255,255,255,0.06)',
    border: '1px solid rgba(255,255,255,0.12)',
    borderRadius: 10, fontFamily: FONT, fontSize: 10,
    color: 'rgba(255,255,255,0.6)', cursor: 'pointer',
  };

  return (
    <>
      <style>{`
        *, *::before, *::after { box-sizing: border-box; }
        body { margin: 0; overflow: hidden; background: #0d0d1a; }
        ::-webkit-scrollbar { width: 4px; height: 4px; }
        ::-webkit-scrollbar-track { background: transparent; }
        ::-webkit-scrollbar-thumb { background: rgba(255,255,255,0.1); border-radius: 2px; }
        input, button, textarea { font-family: inherit; }
        .hov-tab:hover { background: rgba(255,255,255,0.06) !important; }
        .hov-btn:hover { background: rgba(255,255,255,0.14) !important; }
        .hov-new-tab:hover { color: rgba(255,255,255,0.8) !important; }
        .tl-sym { opacity: 0; transition: opacity 0.1s; }
        .tl-group:hover .tl-sym { opacity: 1; }
        @keyframes pulse-teal {
          0%, 100% { box-shadow: 0 0 0 0 rgba(0,212,164,0.4); }
          50%       { box-shadow: 0 0 0 8px rgba(0,212,164,0); }
        }
        .connect-pulse { animation: pulse-teal 2s ease 3; }
        .connect-btn:hover { background: #00b894 !important; transform: scale(1.02); }
        @keyframes hollow-progress {
          0% { transform: translateX(-100%); }
          100% { transform: translateX(350%); }
        }
        @keyframes hollow-spin {
          from { transform: rotate(0deg); }
          to { transform: rotate(360deg); }
        }
        @media (max-width: 700px) {
          .mirror-desktop { padding-top: 28px !important; padding-bottom: 104px !important; }
          .mirror-window { width: calc(100vw - 16px) !important; height: calc(100dvh - 140px) !important; transform: none !important; }
          .mirror-center-title { display: none !important; }
          .mirror-connect { padding: 0 8px !important; font-size: 10px !important; }
          .mirror-log-btn { display: none !important; }
        }
      `}</style>

      <Wallpaper theme={theme} />
      <MenuBar />

      {/* Desktop layer */}
      <div className="mirror-desktop" style={{ position: 'fixed', inset: 0, paddingTop: 24, paddingBottom: 92, display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 10, pointerEvents: 'none' }}>

        {/* Window */}
        <div className="mirror-window" style={{
          pointerEvents: 'all',
          width: 'calc(100vw - 220px)', maxWidth: 1160,
          height: 'calc(100vh - 130px)',
          background: '#0e0e10',
          borderRadius: 10,
          boxShadow: '0 40px 120px rgba(0,0,0,0.8), 0 0 0 1px rgba(255,255,255,0.08)',
          display: 'flex', flexDirection: 'column',
          overflow: 'hidden',
          transform: `translate(${winPos.x}px, ${winPos.y}px)`,
          position: 'relative',
        }}>

          {/* ── Title bar ─────────────────────────────────────────────── */}
          <div
            onMouseDown={onTitleDown}
            style={{
              height: 38, flexShrink: 0,
              background: '#1c1c1e',
              borderRadius: '10px 10px 0 0',
              borderBottom: '1px solid rgba(255,255,255,0.06)',
              display: 'flex', alignItems: 'center',
              padding: '0 12px', cursor: 'grab', userSelect: 'none',
              position: 'relative',
            }}
          >
            {/* Traffic lights */}
            <div
              className="tl-group"
              onMouseEnter={() => setHovTl(true)}
              onMouseLeave={() => setHovTl(false)}
              style={{ display: 'flex', gap: 6, alignItems: 'center', flexShrink: 0 }}
            >
              {[{ c: '#ff5f56', s: '×' }, { c: '#ffbd2e', s: '−' }, { c: '#27c93f', s: '+' }].map(({ c, s }) => (
                <div key={c} style={{ width: 12, height: 12, borderRadius: '50%', background: c, display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer' }}>
                  <span className="tl-sym" style={{ fontSize: 8, color: 'rgba(0,0,0,0.55)', lineHeight: 1, opacity: hovTl ? 1 : 0 }}>{s}</span>
                </div>
              ))}
            </div>

            {/* Center title */}
            <div className="mirror-center-title" style={{ position: 'absolute', left: '50%', transform: 'translateX(-50%)', display: 'flex', alignItems: 'center', gap: 6 }}>
              <HollowMark size={14} opacity={0.6} />
              <span style={{ fontFamily: FONT, fontSize: 12, color: 'rgba(255,255,255,0.6)' }}>Hollow</span>
            </div>

            {/* Right controls */}
            <div style={{ marginLeft: 'auto', display: 'flex', gap: 6, alignItems: 'center', flexShrink: 0 }}>
              <button
                className="connect-btn connect-pulse mirror-connect"
                onClick={() => setShowQR(q => !q)}
                style={{
                  height: 24, padding: '0 14px',
                  background: '#00d4a4',
                  border: 'none', borderRadius: 6,
                  fontFamily: FONT, fontSize: 11, fontWeight: 600,
                  letterSpacing: '0.05em', color: '#000',
                  cursor: 'pointer',
                  transition: 'background 0.15s, transform 0.15s',
                }}
              >⊞ CONNECT</button>
              <button
                className="mirror-log-btn"
                onClick={() => setShowLog(l => !l)}
                style={{ ...tbBtn, background: showLog ? 'rgba(255,255,255,0.18)' : tbBtn.background }}
              >
                ≡ LOG
              </button>
            </div>
          </div>

          {/* ── Tab bar: real Mirror tabs, each with its own session ── */}
          <div role="tablist" aria-label="Mirror tabs" style={{ height: 36, flexShrink: 0, background: '#161618', borderBottom: '1px solid rgba(255,255,255,0.06)', display: 'flex', alignItems: 'center', padding: '0 8px', gap: 2, overflowX: 'auto', overflowY: 'hidden' }}>
            {tabs.map(tab => {
              const isActive = tab.id === activeTabId;
              const label = tabLabel(isActive && currentUrl !== '—' ? currentUrl : tab.url);
              return (
                <div
                  key={tab.id}
                  role="tab"
                  aria-selected={isActive}
                  tabIndex={0}
                  title={tab.url || label}
                  onClick={() => switchTab(tab)}
                  onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); switchTab(tab); } }}
                  className={isActive ? undefined : 'hov-tab'}
                  style={{
                    display: 'flex', alignItems: 'center', gap: 6, height: 28,
                    padding: '0 6px 0 10px', flexShrink: 0, maxWidth: 200,
                    background: isActive ? '#0e0e10' : '#1a1a1c',
                    borderRadius: '6px 6px 0 0',
                    border: `1px solid ${isActive ? 'rgba(255,255,255,0.08)' : 'rgba(255,255,255,0.06)'}`,
                    borderBottom: isActive ? '1px solid #0e0e10' : undefined,
                    cursor: 'pointer', userSelect: 'none', WebkitTapHighlightColor: 'transparent',
                  }}
                >
                  <HollowMark size={10} opacity={isActive ? 0.7 : 0.35} />
                  <span style={{ fontFamily: FONT, fontSize: 11, color: isActive ? 'rgba(255,255,255,0.8)' : 'rgba(255,255,255,0.45)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: 130 }}>
                    {label}
                  </span>
                  <button
                    aria-label={`Close tab ${label}`}
                    title="Close tab"
                    onClick={e => { e.stopPropagation(); handleCloseTab(tab); }}
                    style={{ width: 16, height: 16, flexShrink: 0, background: 'transparent', border: 'none', borderRadius: 4, color: 'rgba(255,255,255,0.4)', fontSize: 12, cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', lineHeight: 1, padding: 0 }}
                  >×</button>
                </div>
              );
            })}

            {/* New tab */}
            <button
              onClick={handleNewTab}
              disabled={openingTab}
              aria-label="New tab"
              title="New tab"
              className="hov-new-tab"
              style={{ width: 28, height: 28, flexShrink: 0, background: 'transparent', border: '1px solid rgba(255,255,255,0.1)', borderRadius: 6, color: 'rgba(255,255,255,0.35)', fontSize: 18, cursor: openingTab ? 'default' : 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', lineHeight: 1, padding: 0 }}
            >
              {openingTab ? '…' : '+'}
            </button>
          </div>

          {/* ── Nav bar ───────────────────────────────────────────────── */}
          <div style={{ height: 40, flexShrink: 0, background: '#161618', borderBottom: '1px solid rgba(255,255,255,0.06)', display: 'flex', alignItems: 'center', padding: '0 12px', gap: 8, position: 'relative' }}>
            <button
              onClick={handleBack} disabled={!backTarget(history) || !!busy}
              title="Back" aria-label="Back"
              style={{ background: 'none', border: 'none', color: backTarget(history) && !busy ? 'rgba(255,255,255,0.85)' : 'rgba(255,255,255,0.2)', fontSize: 16, cursor: backTarget(history) && !busy ? 'pointer' : 'default', padding: '0 2px', lineHeight: 1 }}
            >←</button>
            <button
              onClick={handleForward} disabled={!forwardTarget(history) || !!busy}
              title="Forward" aria-label="Forward"
              style={{ background: 'none', border: 'none', color: forwardTarget(history) && !busy ? 'rgba(255,255,255,0.85)' : 'rgba(255,255,255,0.2)', fontSize: 16, cursor: forwardTarget(history) && !busy ? 'pointer' : 'default', padding: '0 2px', lineHeight: 1 }}
            >→</button>
            <button
              onClick={handleRefresh} disabled={!!busy || currentUrl === '—'}
              title="Refresh" aria-label="Refresh"
              style={{ background: 'none', border: 'none', color: busy ? 'rgba(255,255,255,0.3)' : 'rgba(255,255,255,0.6)', fontSize: 17, cursor: busy ? 'default' : 'pointer', padding: '0 2px', lineHeight: 1, display: 'inline-block', animation: busy ? 'hollow-spin 0.9s linear infinite' : 'none' }}
            >↺</button>

            {/* URL bar: type a URL, a bare domain, or a search query */}
            <div style={{ flex: 1, height: 26, background: 'rgba(255,255,255,0.06)', border: `1px solid ${navError ? 'rgba(255,95,86,0.55)' : 'rgba(255,255,255,0.1)'}`, borderRadius: 6, display: 'flex', alignItems: 'center', padding: '0 4px 0 8px', gap: 5 }}>
              {confidence !== null && (
                <span style={{ fontSize: 11, flexShrink: 0, lineHeight: 1 }}>
                  {confidence >= 0.8 ? '🔒' : '🔓'}
                </span>
              )}
              <input
                type="text"
                value={navInput}
                onChange={e => setNavInput(e.target.value)}
                onKeyDown={e => { if (e.key === 'Enter') { e.currentTarget.blur(); handleNavigate(); } if (e.key === 'Escape') { setNavInput(currentUrl !== '—' ? currentUrl : ''); e.currentTarget.blur(); } }}
                onFocus={e => { navFocusedRef.current = true; e.currentTarget.select(); }}
                onBlur={() => { navFocusedRef.current = false; if (currentUrl !== '—') setNavInput(currentUrl); }}
                placeholder="Search or enter address"
                aria-label="Address or search"
                style={{ flex: 1, background: 'transparent', border: 'none', outline: 'none', fontFamily: FONT, fontSize: 11, color: 'rgba(255,255,255,0.9)', minWidth: 0 }}
              />
              <button
                onClick={handleNavigate} disabled={!!busy || !navInput.trim()}
                title="Go" aria-label="Go"
                style={{ height: 20, padding: '0 10px', background: busy ? 'rgba(255,255,255,0.08)' : '#00d4a4', border: 'none', borderRadius: 4, fontFamily: FONT, fontSize: 10, fontWeight: 700, color: busy ? 'rgba(255,255,255,0.5)' : '#000', cursor: busy ? 'default' : 'pointer', flexShrink: 0 }}
              >{busy ? '…' : 'GO'}</button>
            </div>

            {confidence !== null && (
              <span style={{ fontFamily: FONT, fontSize: 11, fontWeight: 700, color: confColor(confidence), flexShrink: 0 }}>
                {confidence.toFixed(2)}
              </span>
            )}
            {tier && ts && (
              <span style={{ ...pill, color: ts.text, background: ts.bg, border: `1px solid ${ts.text}33` }}>
                {tier === 'mobile-api' ? 'MOBILE' : tier}
              </span>
            )}

            {/* Loading progress */}
            {busy && (
              <div style={{ position: 'absolute', left: 0, right: 0, bottom: -1, height: 2, overflow: 'hidden' }}>
                <div style={{ height: '100%', width: '40%', background: '#00d4a4', animation: 'hollow-progress 1.1s ease-in-out infinite' }} />
              </div>
            )}
          </div>

          {/* Busy / error surface: visible without opening the log */}
          {(busy || navError) && (
            <div style={{
              flexShrink: 0, display: 'flex', alignItems: 'center', gap: 8,
              padding: '5px 12px', fontFamily: FONT, fontSize: 10,
              background: navError ? 'rgba(255,95,86,0.12)' : 'rgba(0,212,164,0.08)',
              color: navError ? '#ff8a80' : 'rgba(255,255,255,0.65)',
              borderBottom: '1px solid rgba(255,255,255,0.06)',
            }}>
              <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {navError ?? `${busy}…`}
              </span>
              {navError && (
                <button onClick={() => setNavError(null)} aria-label="Dismiss error"
                  style={{ background: 'none', border: 'none', color: 'inherit', cursor: 'pointer', fontSize: 12, padding: 0, lineHeight: 1 }}>×</button>
              )}
            </div>
          )}

          {/* ── Content area ──────────────────────────────────────────── */}
          <div style={{ flex: 1, display: 'flex', overflow: 'hidden', minHeight: 0 }}>

            {/* Ghost DOM panel */}
            <div style={{ width: showLog ? '65%' : '100%', display: 'flex', flexDirection: 'column', transition: 'width 0.25s ease', minWidth: 0 }}>
              <div style={{ height: 28, flexShrink: 0, background: '#111113', borderBottom: '1px solid rgba(255,255,255,0.06)', display: 'flex', alignItems: 'center', padding: '0 12px', gap: 12 }}>
                <span style={{ fontFamily: FONT, fontSize: 10, letterSpacing: '0.1em', color: 'rgba(255,255,255,0.3)', flex: 1 }}>GHOST DOM <span style={{ letterSpacing: 0, textTransform: 'none', color: 'rgba(255,255,255,0.22)' }}>interactive: clicks and forms run in the hollow session</span></span>
                {/* Skin theme picker: swatch dots, persisted in localStorage */}
                <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <span style={{ fontFamily: FONT, fontSize: 9, letterSpacing: '0.1em', color: 'rgba(255,255,255,0.3)' }}>THEME</span>
                  {SKIN_THEMES.map(t => (
                    <button
                      key={t.id}
                      title={`${t.label} theme`}
                      aria-label={`${t.label} theme`}
                      aria-pressed={themeId === t.id}
                      onClick={() => pickTheme(t.id)}
                      style={{
                        width: 14, height: 14, borderRadius: '50%', padding: 0,
                        background: t.swatch, cursor: 'pointer',
                        border: themeId === t.id ? '2px solid #ffffff' : '1px solid rgba(255,255,255,0.3)',
                        boxShadow: themeId === t.id ? '0 0 0 1px rgba(0,0,0,0.6)' : 'none',
                      }}
                    />
                  ))}
                </span>
                <span style={{ fontFamily: FONT, fontSize: 10, color: isLive ? '#27c93f' : 'rgba(255,255,255,0.2)', display: 'flex', alignItems: 'center', gap: 4 }}>
                  <span style={{ width: 5, height: 5, borderRadius: '50%', background: isLive ? '#27c93f' : 'rgba(255,255,255,0.15)', display: 'inline-block' }} />
                  {isLive ? 'LIVE' : 'IDLE'}
                </span>
              </div>
              <div style={{ flex: 1, overflow: 'hidden', position: 'relative', display: 'flex', flexDirection: 'column' }}>
                {!sessionId ? (
                  <StartPanel onOpen={async (url) => { await openTab(normalizeNavInput(url) ?? url); }} />
                ) : iframeContent ? (
                  <iframe
                    key={activeTabId ?? 'none'}
                    ref={iframeRef}
                    srcDoc={iframeContent}
                    sandbox="allow-scripts"
                    style={{ width: '100%', height: '100%', border: 'none', background: 'white', display: 'block' }}
                  />
                ) : (
                  <div style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', background: '#0e0e10', fontFamily: FONT }}>
                    <HollowMark size={32} opacity={0.12} />
                    <div style={{ marginTop: 14, fontSize: 11, color: 'rgba(255,255,255,0.18)' }}>
                      {status === 'connecting' ? 'Connecting…' : status === 'polling' ? 'Polling for session…' : 'Waiting for Ghost DOM…'}
                    </div>
                  </div>
                )}
              </div>
            </div>

            {/* Agent log panel */}
            <div style={{ width: showLog ? '35%' : 0, flexShrink: 0, overflow: 'hidden', transition: 'width 0.25s ease', borderLeft: '1px solid rgba(255,255,255,0.06)', display: 'flex', flexDirection: 'column' }}>
              <div style={{ height: 28, flexShrink: 0, background: '#111113', borderBottom: '1px solid rgba(255,255,255,0.06)', display: 'flex', alignItems: 'center', padding: '0 12px' }}>
                <span style={{ fontFamily: FONT, fontSize: 10, letterSpacing: '0.1em', color: 'rgba(255,255,255,0.3)', flex: 1 }}>AGENT LOG</span>
                <span style={{ fontFamily: FONT, fontSize: 10, color: 'rgba(255,255,255,0.2)' }}>{log.length} entries</span>
              </div>
              <div ref={logRef} style={{ flex: 1, overflowY: 'auto', overflowX: 'hidden' }}>
                {log.map(entry => (
                  <LogRow key={entry.id} entry={entry} expanded={expandedIds.has(entry.id)} onToggle={() => toggleExpand(entry.id)} />
                ))}
                {log.length === 0 && (
                  <div style={{ padding: 20, fontFamily: FONT, fontSize: 10, color: 'rgba(255,255,255,0.14)', textAlign: 'center' }}>No entries yet</div>
                )}
              </div>
            </div>
          </div>

          {/* ── Bottom bar ────────────────────────────────────────────── */}
          <div style={{ height: 36, flexShrink: 0, background: '#111113', borderTop: '1px solid rgba(255,255,255,0.06)', display: 'flex', alignItems: 'center', padding: '0 12px', gap: 8 }}>
            <span style={{ fontFamily: FONT, fontSize: 10, letterSpacing: '0.1em', color: 'rgba(255,255,255,0.3)', flexShrink: 0 }}>INTERVENTION ›</span>
            <input
              type="text"
              value={intervention}
              onChange={e => setIntervention(e.target.value)}
              onKeyDown={e => e.key === 'Enter' && submitIntervention()}
              placeholder={staged ? `Staged: "${staged}"` : 'Type instruction for next agent step…'}
              style={{
                flex: 1, height: 24,
                background: 'rgba(255,255,255,0.05)',
                border: '1px solid rgba(255,255,255,0.08)',
                borderRadius: 4, padding: '0 8px',
                fontFamily: FONT, fontSize: 10,
                color: 'rgba(255,255,255,0.8)', outline: 'none',
              }}
              onFocus={e => { e.currentTarget.style.borderColor = 'rgba(255,255,255,0.2)'; }}
              onBlur={e => { e.currentTarget.style.borderColor = 'rgba(255,255,255,0.08)'; }}
            />
            <button
              onClick={submitIntervention}
              className="hov-btn"
              style={{ height: 24, padding: '0 12px', background: 'rgba(255,255,255,0.08)', border: '1px solid rgba(255,255,255,0.15)', borderRadius: 4, fontFamily: FONT, fontSize: 10, color: 'rgba(255,255,255,0.6)', cursor: 'pointer', flexShrink: 0 }}
            >
              STAGE
            </button>
          </div>

        </div>{/* /window */}
      </div>

      <Dock active={!!sessionId} />

      {/* QR modal — rendered at root so window overflow:hidden can't clip it */}
      {showQR && <QRPanel sessionId={sessionId} onClose={() => setShowQR(false)} />}
    </>
  );
}
