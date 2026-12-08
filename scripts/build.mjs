#!/usr/bin/env node
// Redraws every card on the profile from live GitHub data, then rewrites README.md.
// No dependencies. Needs GH_TOKEN or GITHUB_TOKEN in the environment.
//   GH_TOKEN=$(gh auth token) node scripts/build.mjs
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import cfg from './profile.config.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const TOKEN = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
if (!TOKEN) throw new Error('Set GH_TOKEN or GITHUB_TOKEN');

// ─── data ────────────────────────────────────────────────────────────────────

const QUERY = `query($login: String!) {
  user(login: $login) {
    followers { totalCount }
    repositories(ownerAffiliations: OWNER, privacy: PUBLIC, isFork: false, first: 100,
                 orderBy: { field: PUSHED_AT, direction: DESC }) {
      totalCount
      nodes { name description url pushedAt stargazerCount isArchived primaryLanguage { name color } }
    }
    contributionsCollection {
      contributionCalendar { totalContributions weeks { contributionDays { date contributionCount weekday } } }
    }
  }
}`;

async function fetchUser() {
  const res = await fetch('https://api.github.com/graphql', {
    method: 'POST',
    headers: { Authorization: `bearer ${TOKEN}`, 'Content-Type': 'application/json', 'User-Agent': 'profile-redraw' },
    body: JSON.stringify({ query: QUERY, variables: { login: cfg.login } }),
  });
  const json = await res.json();
  if (!res.ok || json.errors) throw new Error(JSON.stringify(json.errors ?? json));
  return json.data.user;
}

const utcDate = (iso) => new Date(`${iso}T00:00:00Z`);
const fmt = (d, opts, locale = 'en-GB') => new Intl.DateTimeFormat(locale, { timeZone: 'UTC', ...opts }).format(d);
const num = (n) => n.toLocaleString('en-US');
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

function stats(user) {
  const cal = user.contributionsCollection.contributionCalendar;
  const days = cal.weeks.flatMap((w) => w.contributionDays);

  const months = new Map();
  for (const d of days) months.set(d.date.slice(0, 7), (months.get(d.date.slice(0, 7)) ?? 0) + d.contributionCount);
  const [bestMonthKey, bestMonthCount] = [...months].reduce((a, b) => (b[1] > a[1] ? b : a));

  const record = days.reduce((a, b) => (b.contributionCount > a.contributionCount ? b : a));

  let longest = 0, run = 0;
  for (const d of days) { run = d.contributionCount > 0 ? run + 1 : 0; longest = Math.max(longest, run); }

  const byWeekday = Array(7).fill(0);
  for (const d of days) byWeekday[d.weekday] += d.contributionCount;

  const recentWeeks = cal.weeks.slice(-26);
  const recentTotal = recentWeeks.flatMap((w) => w.contributionDays).reduce((s, d) => s + d.contributionCount, 0);

  return {
    total: cal.totalContributions,
    bestMonth: { label: fmt(utcDate(`${bestMonthKey}-01`), { month: 'long', year: 'numeric' }), count: bestMonthCount },
    record: { label: fmt(utcDate(record.date), { day: 'numeric', month: 'short', year: 'numeric' }), count: record.contributionCount },
    longest,
    activeDays: days.filter((d) => d.contributionCount > 0).length,
    byWeekday,
    recentWeeks,
    recentTotal,
    repos: user.repositories.totalCount,
    followers: user.followers.totalCount,
  };
}

function shipping(user) {
  const byName = new Map(user.repositories.nodes.map((r) => [r.name, r]));
  return cfg.featured
    .map((n) => byName.get(n))
    .filter((r) => r && !r.isArchived)
    .sort((a, b) => b.pushedAt.localeCompare(a.pushedAt))
    .slice(0, 4);
}

function ago(iso, now = Date.now()) {
  const days = Math.floor((now - new Date(iso)) / 864e5);
  if (days < 1) return 'today';
  if (days < 2) return 'yesterday';
  if (days < 14) return `${days}d ago`;
  if (days < 60) return `${Math.floor(days / 7)}w ago`;
  if (days < 365) return `${Math.floor(days / 30)}mo ago`;
  return `${Math.floor(days / 365)}y ago`;
}

// ─── drawing ─────────────────────────────────────────────────────────────────

const THEMES = {
  dark: {
    card: '#0f1318', raise: '#161b22', line: '#262c36', text: '#f0f3f6', muted: '#9198a1', faint: '#656d76',
    accent: '#d4ff3a', ink: '#0b0e11', accentText: '#d4ff3a', shadow: '#000000', bar: '#2f3a17',
    heat: ['#161b22', '#27330f', '#45601a', '#86ad24', '#d4ff3a'],
    heatText: ['', '#9fb07a', '#d3e2a6', '#0b0e11', '#0b0e11'],
  },
  light: {
    card: '#ffffff', raise: '#f6f8fa', line: '#d1d9e0', text: '#1f2328', muted: '#59636e', faint: '#818b98',
    accent: '#d4ff3a', ink: '#0b0e11', accentText: '#4f7300', shadow: '#1f2328', bar: '#e4efc4',
    heat: ['#eff2f5', '#e8f6b4', '#c9ec62', '#9fd022', '#5f8c00'],
    heatText: ['', '#4a5a18', '#2f3d07', '#1d2803', '#ffffff'],
  },
};

const SANS = `-apple-system, BlinkMacSystemFont, 'Segoe UI', Inter, 'Helvetica Neue', Arial, sans-serif`;
const MONO = `ui-monospace, SFMono-Regular, 'SF Mono', Menlo, Consolas, 'Liberation Mono', monospace`;
const MONO_EM = 0.6; // advance width of one monospace glyph, in em

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const monoW = (s, size) => [...s].length * size * MONO_EM;
// Pin monospace text to its computed width so every font in the stack lines up the same.
// Leading/trailing spaces collapse in SVG, so callers advance by the full string and we draw it trimmed.
const mono = (x, y, s, size, attrs = '') => {
  const lead = s.length - s.trimStart().length, body = s.trim();
  return `<text x="${(x + monoW(' '.repeat(lead), size)).toFixed(1)}" y="${y}" class="m" font-size="${size}" textLength="${monoW(body, size).toFixed(1)}" lengthAdjust="spacingAndGlyphs" ${attrs}>${esc(body)}</text>`;
};

function svg(w, h, title, body, t, css = '') {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" role="img" aria-label="${esc(title)}">
<title>${esc(title)}</title>
<style>
.s{font-family:${SANS}}.m{font-family:${MONO}}
@keyframes blink{0%,49%{opacity:1}50%,100%{opacity:0}}
@keyframes pulse{0%{opacity:.9;transform:scale(1)}100%{opacity:0;transform:scale(2.2)}}
.blink{animation:blink 1.1s steps(1) infinite}
.pulse{transform-box:fill-box;transform-origin:center;animation:pulse 1.8s ease-out infinite}
@media (prefers-reduced-motion: reduce){.blink,.pulse{animation:none}}
${css}
</style>
${body}
</svg>
`;
}

const frame = (w, h, t) => `<rect x=".5" y=".5" width="${w - 1}" height="${h - 1}" rx="16" fill="${t.card}" stroke="${t.line}"/>`;

function hero(t) {
  const W = 840, H = 236;
  let b = frame(W, H, t);

  // Monogram with a live "building" dot.
  b += `<g transform="translate(36 40)">
    <rect width="84" height="84" rx="18" fill="${t.text}"/>
    <text x="42" y="56" text-anchor="middle" class="s" font-size="34" font-weight="900" fill="${t.card}" textLength="50" lengthAdjust="spacingAndGlyphs">${esc(cfg.monogram)}</text>
    <circle cx="80" cy="80" r="11" fill="${t.accent}" class="pulse"/>
    <circle cx="80" cy="80" r="9" fill="${t.accent}" stroke="${t.card}" stroke-width="4"/>
  </g>`;

  // "Hi, I'm" + name in a tilted highlighter block.
  const nameW = cfg.firstName.length * 26;
  b += `<text x="144" y="86" class="s" font-size="42" font-weight="800" fill="${t.text}" textLength="136" lengthAdjust="spacing">Hi, I'm</text>`;
  b += `<g transform="rotate(-2 ${292 + (nameW + 28) / 2} 68)">
    <rect x="295" y="45" width="${nameW + 28}" height="52" rx="8" fill="${t.shadow}"/>
    <rect x="292" y="42" width="${nameW + 28}" height="52" rx="8" fill="${t.accent}"/>
    <text x="306" y="84" class="s" font-size="42" font-weight="900" fill="${t.ink}" textLength="${nameW}" lengthAdjust="spacing">${esc(cfg.firstName)}</text>
  </g>`;

  // Stamp, top right.
  const sl = `${cfg.stamp.label} ↗`, sw = monoW(sl, 12) + 26;
  b += `<g transform="translate(${804 - sw} 30) rotate(4)">
    <rect x="3" y="3" width="${sw}" height="30" rx="6" fill="${t.shadow}"/>
    <rect width="${sw}" height="30" rx="6" fill="${t.accent}" stroke="${t.ink}" stroke-width="1.5"/>
    ${mono(13, 20, sl, 12, `font-weight="700" fill="${t.ink}"`)}
  </g>`;

  b += `<text x="144" y="128" class="s" font-size="16" fill="${t.muted}">${esc(cfg.tagline)}</text>`;

  // Chips.
  let x = 144;
  cfg.chips.forEach((c, i) => {
    const w = monoW(c, 11.5) + 22;
    b += i === 0
      ? `<rect x="${x}" y="146" width="${w}" height="26" rx="13" fill="none" stroke="${t.accentText}" stroke-width="1.5"/>`
      : `<rect x="${x}" y="146" width="${w}" height="26" rx="13" fill="${t.raise}" stroke="${t.line}"/>`;
    b += mono(x + 11, 163, c, 11.5, `fill="${i === 0 ? t.accentText : t.muted}"`);
    x += w + 8;
  });

  // Terminal line with a blinking cursor.
  b += `<line x1="36" y1="192" x2="804" y2="192" stroke="${t.line}" stroke-dasharray="3 5"/>`;
  const parts = [['~ $ ', t.accentText, 700], [`${cfg.now.cmd}  `, t.text, 600], [`// ${cfg.now.comment}`, t.faint, 400]];
  x = 36;
  for (const [s, fill, wt] of parts) { b += mono(x, 216, s, 13, `fill="${fill}" font-weight="${wt}"`); x += monoW(s, 13); }
  b += `<rect x="${x + 4}" y="204" width="8" height="15" fill="${t.accentText}" class="blink"/>`;

  return svg(W, H, `Hi, I'm ${cfg.firstName}. ${cfg.tagline}`, b, t);
}

function linkButton(l, t) {
  const pad = 18, H = 40;
  const w = pad * 2 + monoW(l.label, 13) + (l.sub ? monoW(` ${l.sub}`, 12) : 0);
  const W = Math.ceil(w) + 4;
  const fill = l.accent ? t.accent : t.card, fg = l.accent ? t.ink : t.text;
  let b = `<rect x="3" y="3" width="${W - 4}" height="${H - 4}" rx="10" fill="${l.accent ? t.shadow : 'none'}"/>`;
  b += `<rect x=".75" y=".75" width="${W - 4.5}" height="${H - 4.5}" rx="10" fill="${fill}" stroke="${l.accent ? t.ink : t.line}" stroke-width="1.5"/>`;
  b += mono(pad, 23, l.label, 13, `font-weight="700" fill="${fg}"`);
  if (l.sub) b += mono(pad + monoW(`${l.label} `, 13), 23, l.sub, 12, `fill="${t.faint}"`);
  return { svg: svg(W, H, l.label, b, t), width: W };
}

function statsCard(s, t, redrawn) {
  const W = 840, H = 252;
  let b = frame(W, H, t);
  b += `<text x="32" y="48" class="s" font-size="22" font-weight="800" fill="${t.text}">On GitHub</text>`;
  const r = `redrawn every night · ${redrawn}`;
  b += mono(808 - monoW(r, 11), 46, r, 11, `fill="${t.faint}"`);

  const tiles = [
    { n: num(s.total), cap: ['contributions in', 'the last year'], hot: true },
    { n: num(s.bestMonth.count), cap: ['my most productive month,', s.bestMonth.label] },
    { n: num(s.record.count), cap: ['my record for a single day,', s.record.label] },
  ];
  tiles.forEach((tile, i) => {
    const x = 32 + i * 264;
    b += tile.hot
      ? `<rect x="${x}" y="70" width="248" height="104" rx="12" fill="${t.accent}"/>`
      : `<rect x="${x}" y="70" width="248" height="104" rx="12" fill="${t.raise}" stroke="${t.line}"/>`;
    b += `<text x="${x + 20}" y="124" class="s" font-size="44" font-weight="900" letter-spacing="-1.5" fill="${tile.hot ? t.ink : t.text}">${tile.n}</text>`;
    tile.cap.forEach((c, j) => { b += mono(x + 20, 146 + j * 14, c, 10.5, `fill="${tile.hot ? t.ink : t.muted}" ${tile.hot ? 'opacity=".72"' : ''}`); });
  });

  b += `<rect x="32" y="188" width="776" height="44" rx="10" fill="${t.raise}" stroke="${t.line}"/>`;
  const strip = [
    ['longest streak', `${s.longest} days`], ['active days', num(s.activeDays)],
    ['public repos', num(s.repos)], ['followers', num(s.followers)],
  ];
  strip.forEach(([label, value], i) => {
    const x = 52 + i * 194;
    if (i) b += `<line x1="${x - 20}" y1="198" x2="${x - 20}" y2="222" stroke="${t.line}"/>`;
    b += mono(x, 215, label, 10.5, `fill="${t.faint}"`);
    b += `<text x="${x + monoW(label, 10.5) + 10}" y="216" class="s" font-size="16" font-weight="800" fill="${t.text}">${esc(value)}</text>`;
  });
  return svg(W, H, `${num(s.total)} contributions in the last year`, b, t);
}

function heatmap(s, t) {
  const W = 840, H = 364, C = 26, G = 4, X0 = 32, Y0 = 98;
  const weeks = s.recentWeeks;
  const counts = weeks.flatMap((w) => w.contributionDays.map((d) => d.contributionCount)).filter(Boolean).sort((a, b) => a - b);
  const q = (p) => counts[Math.min(counts.length - 1, Math.floor(p * counts.length))] ?? 0;
  const [q1, q2, q3] = [q(0.25), q(0.5), q(0.75)];
  const level = (n) => (n === 0 ? 0 : n <= q1 ? 1 : n <= q2 ? 2 : n <= q3 ? 3 : 4);

  let b = frame(W, H, t);
  b += `<text x="32" y="50" class="s" fill="${t.text}"><tspan font-size="26" font-weight="900" fill="${t.accentText}">${num(s.recentTotal)}</tspan><tspan font-size="16" font-weight="700" dx="8">contributions in the last 6 months</tspan></text>`;

  let lastMonth = '';
  const lastDay = weeks.at(-1).contributionDays.at(-1).date;
  weeks.forEach((w, i) => {
    const x = X0 + i * (C + G);
    const m = w.contributionDays[0].date.slice(0, 7);
    if (m !== lastMonth && w.contributionDays[0].date.slice(8) <= '07') {
      b += mono(x, 86, fmt(utcDate(`${m}-01`), { month: 'short' }, 'en-US'), 10.5, `fill="${t.faint}"`);
    }
    lastMonth = m;
    for (const d of w.contributionDays) {
      const y = Y0 + d.weekday * (C + G), lv = level(d.contributionCount);
      b += `<rect x="${x}" y="${y}" width="${C}" height="${C}" rx="5" fill="${t.heat[lv]}"${lv ? '' : ` stroke="${t.line}" stroke-opacity=".6"`}/>`;
      if (d.contributionCount) {
        const label = d.contributionCount > 999 ? '1k+' : String(d.contributionCount);
        const fs = label.length > 2 ? 8.5 : 9.5;
        b += `<text x="${x + C / 2}" y="${y + C / 2 + 3.2}" text-anchor="middle" class="m" font-size="${fs}" font-weight="700" fill="${t.heatText[lv]}">${label}</text>`;
      }
      if (d.date === lastDay) {
        b += `<rect x="${x - 2}" y="${y - 2}" width="${C + 4}" height="${C + 4}" rx="7" fill="none" stroke="${t.accentText}" stroke-width="1.5"/>`;
        b += `<rect x="${x}" y="${y}" width="${C}" height="${C}" rx="5" fill="none" stroke="${t.accentText}" stroke-width="2" class="pulse"/>`;
      }
    }
  });

  b += mono(32, 340, 'contributions per day · ringed square is today', 10.5, `fill="${t.faint}"`);
  let lx = 808 - monoW('more', 10.5);
  b += mono(lx, 340, 'more', 10.5, `fill="${t.faint}"`);
  for (let i = 4; i >= 0; i--) { lx -= 18; b += `<rect x="${lx}" y="329" width="13" height="13" rx="3" fill="${t.heat[i]}"${i ? '' : ` stroke="${t.line}"`}/>`; }
  b += mono(lx - 6 - monoW('less', 10.5), 340, 'less', 10.5, `fill="${t.faint}"`);
  return svg(W, H, `${num(s.recentTotal)} contributions in the last 6 months`, b, t);
}

function rhythm(s, t) {
  const W = 840, H = 224;
  let b = frame(W, H, t);
  const order = [1, 2, 3, 4, 5, 6, 0];
  const total = s.byWeekday.reduce((a, n) => a + n, 0) || 1;
  const max = Math.max(...s.byWeekday, 1);
  const busiest = s.byWeekday.indexOf(max);

  b += `<text x="32" y="48" class="s" font-size="18" font-weight="800" fill="${t.text}">When I ship</text>`;
  const sub = `busiest on ${WEEKDAYS[busiest]}s · ${Math.round((max / total) * 100)}% of the year`;
  b += mono(32, 68, sub, 11, `fill="${t.muted}"`);
  order.forEach((wd, i) => {
    const x = 32 + i * 52, h = Math.max(4, Math.round((s.byWeekday[wd] / max) * 92)), y = 184 - h, top = wd === busiest;
    b += `<rect x="${x}" y="${y}" width="36" height="${h}" rx="6" fill="${top ? t.accent : t.bar}"/>`;
    b += `<text x="${x + 18}" y="${y - 7}" text-anchor="middle" class="m" font-size="10" fill="${top ? t.accentText : t.faint}" font-weight="${top ? 700 : 400}">${num(s.byWeekday[wd])}</text>`;
    b += `<text x="${x + 18}" y="204" text-anchor="middle" class="m" font-size="10.5" fill="${top ? t.text : t.faint}" font-weight="${top ? 700 : 400}">${WEEKDAYS[wd].slice(0, 3)}</text>`;
  });

  b += `<line x1="420" y1="32" x2="420" y2="196" stroke="${t.line}" stroke-dasharray="3 5"/>`;
  b += `<text x="452" y="48" class="s" font-size="18" font-weight="800" fill="${t.text}">What I ship with</text>`;
  b += mono(452, 68, 'the stack behind most of the squares', 11, `fill="${t.muted}"`);
  let x = 452, y = 88;
  for (const item of cfg.stack) {
    const w = monoW(item, 12) + 24;
    if (x + w > 808) { x = 452; y += 38; }
    b += `<rect x="${x}" y="${y}" width="${w}" height="28" rx="8" fill="${t.raise}" stroke="${t.line}"/>`;
    b += mono(x + 12, y + 18.5, item, 12, `fill="${t.text}"`);
    x += w + 8;
  }
  return svg(W, H, `Busiest on ${WEEKDAYS[busiest]}s`, b, t);
}

function wrap(text, max, lines) {
  const out = [''];
  for (const word of text.split(/\s+/)) {
    const cur = out.at(-1);
    if ((cur + ' ' + word).trim().length <= max) out[out.length - 1] = (cur + ' ' + word).trim();
    else out.push(word);
  }
  if (out.length > lines) { out.length = lines; out[lines - 1] = out[lines - 1].replace(/\s*\S*$/, '') + '…'; }
  return out;
}

function repoCard(r, t) {
  const W = 412, H = 136;
  let b = frame(W, H, t);
  b += `<text x="22" y="40" class="s" font-size="17" font-weight="800" fill="${t.text}">${esc(r.name)}</text>`;
  b += mono(372, 38, '↗', 14, `fill="${t.faint}"`);
  const desc = r.description || cfg.blurbs[r.name] || '';
  wrap(desc, 56, 2).forEach((line, i) => {
    b += `<text x="22" y="${68 + i * 19}" class="s" font-size="13" fill="${t.muted}">${esc(line)}</text>`;
  });
  const lang = r.primaryLanguage;
  if (lang) {
    b += `<circle cx="27" cy="113" r="5" fill="${lang.color || t.faint}"/>`;
    b += mono(38, 117, lang.name, 11, `fill="${t.muted}"`);
  }
  const right = `${r.stargazerCount ? `★ ${r.stargazerCount} · ` : ''}pushed ${ago(r.pushedAt)}`;
  b += mono(390 - monoW(right, 11), 117, right, 11, `fill="${t.faint}"`);
  return svg(W, H, `${r.name}: ${desc}`, b, t);
}

function sectionLabel(title, note, t) {
  const W = 840, H = 40;
  let b = `<rect x="4" y="16" width="10" height="10" rx="2" fill="${t.accent}" stroke="${t.ink}"/>`;
  b += `<text x="24" y="26" class="s" font-size="16" font-weight="800" fill="${t.text}">${esc(title)}</text>`;
  b += mono(836 - monoW(note, 11), 26, note, 11, `fill="${t.faint}"`);
  return svg(W, H, title, b, t);
}

// ─── output ──────────────────────────────────────────────────────────────────

const pic = (file, alt, width) =>
  `<picture><source media="(prefers-color-scheme: dark)" srcset="assets/dark/${file}"><img alt="${esc(alt)}" src="assets/light/${file}"${width ? ` width="${width}"` : ''}></picture>`;

async function main() {
  const user = await fetchUser();
  const s = stats(user);
  const repos = shipping(user);
  const redrawn = new Intl.DateTimeFormat('en-GB', { timeZone: cfg.timezone, day: 'numeric', month: 'short', year: 'numeric' }).format(new Date());

  const linkWidths = [];
  for (const [name, t] of Object.entries(THEMES)) {
    const dir = join(ROOT, 'assets', name);
    await mkdir(dir, { recursive: true });
    const files = {
      'hero.svg': hero(t),
      'stats.svg': statsCard(s, t, redrawn),
      'heatmap.svg': heatmap(s, t),
      'rhythm.svg': rhythm(s, t),
      'shipping.svg': sectionLabel('Now shipping', 'the repos I pushed to last', t),
    };
    cfg.links.forEach((l, i) => { const btn = linkButton(l, t); files[`link-${i}.svg`] = btn.svg; linkWidths[i] = btn.width; });
    repos.forEach((r, i) => { files[`repo-${i}.svg`] = repoCard(r, t); });
    await Promise.all(Object.entries(files).map(([f, c]) => writeFile(join(dir, f), c)));
  }

  const links = cfg.links.map((l, i) => `<a href="${l.url}">${pic(`link-${i}.svg`, l.sub ? `${l.label} ${l.sub}` : l.label)}</a>`).join('&nbsp;');
  const cards = repos.map((r, i) => `<a href="${r.url}">${pic(`repo-${i}.svg`, r.name, '49%')}</a>`);
  const readme = `<!-- Generated by scripts/build.mjs. Edit scripts/profile.config.mjs instead; a GitHub Action redraws this nightly. -->
<p align="center">
  ${pic('hero.svg', `Hi, I'm ${cfg.firstName}. ${cfg.tagline}`, '100%')}
</p>

<p align="center">
  ${links}
</p>

<p align="center">
  ${pic('stats.svg', `${num(s.total)} contributions in the last year`, '100%')}
</p>

<p align="center">
  ${pic('heatmap.svg', `${num(s.recentTotal)} contributions in the last 6 months`, '100%')}
</p>

<p align="center">
  ${pic('shipping.svg', 'Now shipping', '100%')}
  ${cards.slice(0, 2).join('\n  ')}
  ${cards.slice(2).join('\n  ')}
</p>

<p align="center">
  ${pic('rhythm.svg', 'When I ship, and what with', '100%')}
</p>

<p align="center"><sub>
  Every card above is drawn from live GitHub data by <a href="scripts/build.mjs">a dependency-free script</a> and <a href=".github/workflows/redraw.yml">redrawn every night</a>.
  &nbsp;·&nbsp; <a href="${cfg.coffee}">Buy me a coffee ☕</a>
</sub></p>
`;
  await writeFile(join(ROOT, 'README.md'), readme);
  console.log(`Redrew ${Object.keys(THEMES).length} themes · ${num(s.total)} contributions · shipping: ${repos.map((r) => r.name).join(', ')}`);
}

await main();
