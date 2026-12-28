(() => {
  const DAY = 864e5;
  const parse = s => Date.UTC(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10));
  const utc = o => new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', ...o }).format;
  const fd = utc({ month: 'short', day: 'numeric' });
  const fdy = utc({ month: 'short', day: 'numeric', year: 'numeric' });
  const month = utc({ month: 'short' });
  const fm = t => `${month(t)} ’${String(new Date(t).getUTCFullYear()).slice(2)}`;
  const n = v => Math.round(v).toLocaleString('en-US');
  const compact = v =>
    v >= 1e6
      ? (v / 1e6).toFixed(1).replace(/\.0$/, '') + 'M'
      : v >= 1e3
        ? (v / 1e3).toFixed(v >= 1e4 ? 0 : 1).replace(/\.0$/, '') + 'K'
        : String(v);

  // MARK: Buckets

  // a series is { start, days }: one array of values per day, or null for a day without data
  const periodRange = (series, period) => {
    const len = series.days.length;
    return { i0: period > 0 ? Math.max(0, len - period) : 0, i1: len - 1 };
  };

  const bucketKind = days => (days <= 92 ? 'day' : days <= 366 ? 'week' : 'month');

  const bucketKey = (t, kind) => {
    if (kind === 'day') return t;
    const d = new Date(t);
    if (kind === 'week') return t - ((d.getUTCDay() + 6) % 7) * DAY;
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
  };

  const bucketSize = (key, kind) => {
    if (kind === 'day') return 1;
    if (kind === 'week') return 7;
    const d = new Date(key);
    return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  };

  const buckets = (series, period) => {
    const start = parse(series.start);
    const width = series.days.find(x => x)?.length ?? 0;
    const { i0, i1 } = periodRange(series, period);
    const kind = bucketKind(i1 - i0 + 1);
    const list = [];
    const map = new Map();

    for (let i = i0; i <= i1; i++) {
      const t = start + i * DAY;
      const key = bucketKey(t, kind);
      let b = map.get(key);
      if (!b) {
        b = { key, from: t, to: t, days: 0, have: 0, s: new Array(width).fill(0) };
        map.set(key, b);
        list.push(b);
      }

      b.to = t;
      b.days++;
      const v = series.days[i];
      if (v) {
        b.have++;
        for (let j = 0; j < width; j++) b.s[j] += v[j];
      }
    }

    // under half the days collected: drawn as a gap, not as a short bar
    for (const b of list) b.gap = b.have / b.days < 0.5;
    return { kind, list };
  };

  const bucketLabel = (b, kind) => (kind === 'month' ? fm(b.key) : fd(b.key));

  // GitHub's traffic for today and yesterday is still incomplete
  const recent = (t, today) => (t === today ? 'today' : t === today - DAY ? 'yesterday' : null);

  const bucketTitle = (b, kind, today) => {
    if (kind !== 'day') return `${fd(b.from)} – ${fdy(b.to)}`;
    const r = recent(b.from, today);
    return fdy(b.from) + (r ? ` (${r}, partial)` : '');
  };

  const bucketNotes = (b, kind, today) => {
    const out = [];
    if (b.days < bucketSize(b.key, kind)) out.push(`Partial ${kind}`);
    if (kind !== 'day' && b.to >= today - DAY) out.push('Last 2 days still incomplete');
    if (b.have < b.days) out.push(`${b.have} of ${b.days} days collected`);
    return out;
  };

  const gapRanges = list => {
    const out = [];
    let a = null;
    list.forEach((b, i) => {
      if (b.gap && a == null) a = i;
      if (!b.gap && a != null) {
        out.push([a, i - 1]);
        a = null;
      }
    });

    if (a != null) out.push([a, list.length - 1]);
    return out;
  };

  // MARK: Charts

  // swiftplot is an ES module and app.js a classic script: it is imported with the first chart
  let lib = null;
  const swiftplot = () => (lib ??= import(document.getElementById('swiftplot').href));

  const theme = {
    text: 'var(--muted)',
    muted: 'var(--line-strong)',
    grid: 'var(--line)',
    surface: 'var(--card)',
    border: 'var(--line-strong)',
  };

  // counts: whole steps, about four of them, the top of the axis on a tick
  const yAxis = (sp, max) => {
    const raw = Math.max(1, max / 4);
    const p = 10 ** Math.floor(Math.log10(raw));
    const step = [1, 2, 5, 10].map(k => k * p).find(x => x >= raw);
    return sp.ticked({ domain: [0, 'nice'], label: '', format: compact }, { step });
  };

  const div = (parent, cls, text) => {
    const el = parent.appendChild(document.createElement('div'));
    el.className = cls;
    if (text) el.textContent = text;
    return el;
  };

  // the hatch over days without data, the period's label and the tooltip are the page's own nodes in the
  // chart's overlay: tip(x) gives { x, y?, title, rows: [{ color, text }], notes } for the x under the pointer
  const chart = (sp, el, { gaps, label, tip, ...opts }) => {
    let layout = null;
    let ui = null;

    const place = () => {
      if (!ui || !layout?.xPx) return;
      const { xPx, margin: m, width, height } = layout;
      gaps.forEach(([a, b], i) => {
        const x0 = Math.max(m.left, xPx(a));
        const x1 = Math.min(width - m.right, xPx(b));
        Object.assign(ui.gaps[i].style, {
          left: `${x0}px`,
          width: `${Math.max(0, x1 - x0)}px`,
          top: `${m.top}px`,
          height: `${height - m.top - m.bottom}px`,
        });
      });

      // inside the period's band at its bottom right, or left of it when the band is too narrow
      if (label) {
        const x0 = Math.max(m.left, xPx(label.x1));
        const x1 = Math.min(width - m.right, xPx(label.x2));
        const { offsetWidth: w, offsetHeight: h } = ui.label;
        const right = w + 16 < x1 - x0 ? x1 - 8 : x0 - 6;
        Object.assign(ui.label.style, { left: `${right - w}px`, top: `${height - m.bottom - 6 - h}px` });
      }
    };

    const hover = h => {
      if (!ui) return;
      const at = h && layout?.xValue && tip(layout.xValue(h.px));
      ui.cross.hidden = ui.box.hidden = ui.dot.hidden = !at;
      if (!at) return;

      const { xPx, yPx, margin: m, width, height } = layout;
      const x = xPx(at.x);
      Object.assign(ui.cross.style, { left: `${x}px`, top: `${m.top}px`, height: `${height - m.top - m.bottom}px` });
      ui.dot.hidden = at.y == null;
      if (at.y != null) Object.assign(ui.dot.style, { left: `${x}px`, top: `${yPx(at.y)}px` });

      ui.box.replaceChildren();
      div(ui.box, 'title', at.title);
      for (const r of at.rows) {
        const sw = document.createElement('i');
        sw.style.background = r.color;
        div(ui.box, 'row', r.text).prepend(sw);
      }
      for (const x of at.notes) div(ui.box, 'note', x);

      const { offsetWidth: w, offsetHeight: bh } = ui.box;
      const left = x + 12 + w <= width - m.right || x - 12 - w < 0 ? x + 12 : x - 12 - w;
      const top = Math.min(Math.max(0, h.py - bh / 2), height - bh);
      Object.assign(ui.box.style, { left: `${left}px`, top: `${top}px` });
    };

    const c = sp.plot(el, {
      ...opts,
      theme,
      use: [
        sp.onLayout(l => {
          layout = l;
          place();
        }),
        sp.onHover(hover),
      ],
    });

    const ov = c.overlay;
    ui = {
      gaps: gaps.map(() => div(ov, 'gap-band')),
      label: label && div(ov, 'chart-label', label.text),
      cross: div(ov, 'chart-cross'),
      dot: div(ov, 'chart-dot'),
      box: div(ov, 'chart-tip'),
    };
    ui.cross.hidden = ui.dot.hidden = ui.box.hidden = true;
    place();
    return c;
  };

  let charts = [];

  // unique is drawn inside total
  const trafficChart = (sp, id, title, D, ti, ui) => {
    const el = document.getElementById(id);
    if (!el) return;

    const { kind, list } = buckets(D.daily, D.period);
    const today = parse(D.today);
    const col = f => Float64Array.from(list, b => (b.gap ? NaN : f(b.s)));
    const [x1, x2] = sp.bands(list.length);
    const series = [
      { label: 'Total', color: 'var(--traffic-tint)', y: col(s => s[ti]) },
      { label: 'Unique', color: 'var(--traffic)', y: col(s => Math.min(s[ui], s[ti])) },
    ];

    charts.push(
      chart(sp, el, {
        x: sp.band({ label: '', categories: list.map(b => bucketLabel(b, kind)) }),
        y: yAxis(sp, Math.max(0, ...series[0].y.filter(v => v > 0))),
        marks: series.map(s => sp.bar({ ...s, x1, x2, radius: 3, maxWidth: 24 })),
        description: `${title}: total and unique`,
        gaps: gapRanges(list).map(([a, b]) => [a - 0.5, b + 0.5]),
        tip: v => {
          const i = Math.round(v);
          const b = list[i];
          if (!b) return null;
          return {
            x: i,
            title: bucketTitle(b, kind, today),
            rows: series.map(s => ({ color: s.color, text: `${s.label}: ${b.gap ? 'no data' : n(s.y[i])}` })),
            notes: bucketNotes(b, kind, today),
          };
        },
      }),
    );

    const key = el.closest('section')?.querySelector('.gap-key');
    if (key) key.hidden = !list.some(b => b.gap);
  };

  // stacked by release: the top ones of the period, then the rest together
  const downloadsChart = (sp, id, D) => {
    const el = document.getElementById(id);
    if (!el || !D.downloads) return;

    const { kind, list } = buckets(D.downloads, D.period);
    const today = parse(D.today);
    const x = Float64Array.from(list, (_, i) => i);
    const series = D.downloads.labels.map((label, j) => ({
      label,
      color: `var(--s${j + 1})`,
      y: Float64Array.from(list, b => (b.gap ? NaN : b.s[j])),
    }));

    charts.push(
      chart(sp, el, {
        x: sp.band({ label: '', categories: list.map(b => bucketLabel(b, kind)) }),
        y: yAxis(sp, Math.max(0, ...list.map((b, i) => series.reduce((sum, s) => sum + (s.y[i] || 0), 0)))),
        marks: series.map(s => sp.bar({ ...s, x, stack: 'releases', maxWidth: 24 })),
        description: 'Downloads by release',
        gaps: gapRanges(list).map(([a, b]) => [a - 0.5, b + 0.5]),
        tip: v => {
          const i = Math.round(v);
          const b = list[i];
          if (!b) return null;
          const shown = series.filter(s => s.y[i] > 0);
          return {
            x: i,
            title: bucketTitle(b, kind, today),
            rows: shown.map(s => ({ color: s.color, text: `${s.label}: ${n(s.y[i])}` })),
            notes: [`Total: ${n(shown.reduce((sum, s) => sum + s.y[i], 0))}`, ...bucketNotes(b, kind, today)],
          };
        },
      }),
    );

    const key = el.closest('section')?.querySelector('.gap-key');
    if (key) key.hidden = !list.some(b => b.gap);
  };

  const monthTicks = (min, max, wide) => {
    if (max - min < 100 * DAY) {
      const out = [];
      const step = max - min < 40 * DAY ? 7 : 14;
      for (let t = max; t >= min; t -= step * DAY) out.unshift(t);
      return out;
    }

    const months = (max - min) / (30 * DAY);
    const step = months > (wide ? 36 : 12) ? 6 : months > (wide ? 18 : 6) ? 3 : months > 8 ? 2 : 1;
    const out = [];
    const d = new Date(min);
    let t = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
    while (t <= max) {
      const m = new Date(t).getUTCMonth();
      if (m % step === 0) out.push(t);
      t = Date.UTC(new Date(t).getUTCFullYear(), m + 1, 1);
    }

    return out;
  };

  const starsPoints = D => {
    const gaps = D.gaps.map(([a, b]) => [parse(a), parse(b)]);
    const pts = [];
    for (const [d, s] of D.stars) {
      const x = parse(d);
      const last = pts.at(-1);
      const gap = last && gaps.find(([a, b]) => x >= b && last.x <= a);
      if (gap) {
        // so a lone point before a gap still draws a line
        if (last.x < gap[0]) pts.push({ x: gap[0], y: last.y });
        pts.push({ x: gap[0] + DAY, y: null });
      }

      pts.push({ x, y: s });
    }

    // a stale value ends the line; the server sends the gap after it
    const today = parse(D.today);
    const last = pts.at(-1);
    if (last && last.x < today && today - last.x <= 3 * DAY) pts.push({ x: today, y: last.y });
    return { pts, gaps };
  };

  const starsChart = (sp, id, D) => {
    const el = document.getElementById(id);
    if (!el || !D.stars.length) return;

    const { pts, gaps } = starsPoints(D);
    const known = pts.filter(p => p.y != null);
    const today = parse(D.today);
    const min = pts[0].x;
    const max = Math.max(today, min + DAY);
    const wide = el.clientWidth > 600;
    const from = D.period > 0 ? today - D.period * DAY : null;
    const end = pts.at(-1);

    const x = Float64Array.from(pts, p => p.x);
    const y = Float64Array.from(pts, p => p.y ?? NaN);
    const label = from != null && from > min ? { x1: from, x2: today, text: D.window_label } : null;
    const format = v => (max - min < 100 * DAY ? fd(v) : fm(v));

    charts.push(
      chart(sp, el, {
        x: sp.ticked(sp.time({ label: '', domain: [min, max], format }), monthTicks(min, max, wide)),
        y: yAxis(sp, Math.max(...known.map(p => p.y))),
        marks: [
          ...(label ? [sp.zone({ x1: from, x2: today, color: 'var(--rowbar)', alpha: 1 })] : []),
          sp.line({ x, y, color: 'var(--stars)', width: 2, fill: sp.gradient(0.13, 0.13), label: 'Stars' }),
          sp.dots({ x: [end.x], y: [end.y], r: [6], color: 'var(--card)' }),
          sp.dots({ x: [end.x], y: [end.y], r: [4], color: 'var(--stars)' }),
        ],
        description: 'Stars over time',
        gaps,
        label,
        tip: v => {
          const p = known.reduce((a, b) => (Math.abs(b.x - v) < Math.abs(a.x - v) ? b : a));
          return {
            x: p.x,
            y: p.y,
            title: fdy(p.x),
            rows: [{ color: 'var(--stars)', text: `Stars: ${n(p.y)}` }],
            notes: [],
          };
        },
      }),
    );
  };

  let current = null;

  const render = async () => {
    const sp = await swiftplot();
    charts.forEach(x => x.destroy());
    charts = [];
    if (!current) return;

    if (current.daily.start) {
      trafficChart(sp, 'chart_views', 'Views', current, 2, 3);
      trafficChart(sp, 'chart_clones', 'Clones', current, 0, 1);
    }

    starsChart(sp, 'chart_stars', current);
    downloadsChart(sp, 'chart_downloads', current);
  };

  window.renderRepo = data => {
    current = data;
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', render, { once: true });
    else render();
  };

  // charts read colors from CSS: redraw on theme change
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', render);

  // an emptied search box leaves no "q=" in the URL
  document.addEventListener('htmx:configRequest', e => {
    const params = e.detail.parameters;
    for (const k of Object.keys(params)) if (params[k] === '') delete params[k];
  });

  // keyup, not search: htmx's "changed" would skip retyping the text that was cleared
  document.addEventListener('click', e => {
    const input = e.target.closest('[data-clear]')?.previousElementSibling;
    if (!input) return;

    input.value = '';
    input.focus();
    input.dispatchEvent(new Event('keyup'));
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });

  // MARK: Tables

  // tables opened with "Show all" stay open across htmx sort swaps
  const expanded = new Set();

  const showAll = (card, focus) => {
    const rows = [...card.querySelectorAll('tr[hidden]')];
    rows.forEach(x => {
      x.hidden = false;
    });
    card.querySelector('[data-show-all]')?.remove();

    if (focus && rows.length) {
      rows[0].tabIndex = -1;
      rows[0].focus();
    }
  };

  document.addEventListener('click', e => {
    const card = e.target.closest('[data-show-all]')?.closest('.card');
    if (!card) return;

    expanded.add(card.id);
    showAll(card, true);
  });

  document.addEventListener('htmx:load', e => {
    const root = e.detail.elt;
    for (const card of [root, ...root.querySelectorAll('.card')]) {
      if (card.id && expanded.has(card.id)) showAll(card);
    }
  });

  // MARK: Card builder

  window.cardBuilder = () => {
    const form = document.getElementById('card_form');
    const f = form.elements;
    const history = () => f.card.value === 'history';
    const defaultPeriod = () => (history() ? 'tracked' : '30d');
    let periodTouched = false;

    const names = form.dataset.repos.split(' ').filter(Boolean);
    const isRepo = x => names.includes(x);

    // through toISOString, as Date alone rolls 2023-02-30 over to March
    const isDate = x => {
      const date = new Date(x);
      return !isNaN(date) && date.toISOString().slice(0, 10) === x;
    };

    // the input's value for the URL: a wrong one is left out and marked
    const valid = (input, ok) => {
      const good = ok(input.value);
      input.setAttribute('aria-invalid', !good && input.value !== '');
      return good ? input.value : '';
    };

    const update = () => {
      const scope = history() ? f.scope.value : 'all';
      const compare = scope === 'compare';
      const since = history() ? valid(f.since, isDate) : '';

      const shown = {
        scope: history(),
        repo: scope !== 'all',
        compare,
        since: history(),
        period: !since,
        log: history(),
        align: compare,
      };

      form.querySelectorAll('[data-field]').forEach(x => {
        if (x.dataset.field in shown) x.hidden = !shown[x.dataset.field];
      });

      // only what differs from the card's defaults, so the embed stays short
      const query = [];
      const picks = [...f.repo].map(x => valid(x, isRepo));
      const repos = [...new Set(picks)].filter(Boolean);
      if (compare && repos.length) query.push(`repos=${repos.join(',')}`);
      if (since) query.push(`since=${since}`);
      else if (f.period.value !== defaultPeriod()) query.push(`period=${f.period.value}`);
      if (f.theme.value !== 'auto') query.push(`theme=${f.theme.value}`);
      if (history() && f.log.checked) query.push('log=1');
      if (compare && f.align.checked) query.push('align=1');

      const path = scope === 'one' && picks[0] ? `${picks[0]}/history` : f.card.value;
      const url = `${location.origin}/card/${path}.svg${query.length ? '?' : ''}${query.join('&')}`;
      const alt = form.querySelector('[name=card]:checked').labels[0].textContent;
      // 800 is the cards' own width, the embed needs none
      const width = f.width.value === '800' ? '' : f.width.value;
      const tag = `<img src="${url}"${width && ` width="${width}"`} alt="${alt}">`;

      const img = document.getElementById('card_preview');
      img.src = url;
      img.alt = alt;
      img.style.width = width && `${width}px`;

      document.getElementById('embed_md').textContent = width ? tag : `![${alt}](${url})`;
      document.getElementById('embed_note').hidden = !width;
      document.getElementById('embed_html').textContent = tag;

      form.querySelectorAll('[data-width]').forEach(x => {
        x.setAttribute('aria-pressed', x.dataset.width === f.width.value);
      });
    };

    // the repo inputs share one dropdown: it moves under the input in use
    const list = document.getElementById('repo_list');
    let cur;
    let active = -1;

    const mark = i => {
      list.children[active]?.removeAttribute('aria-selected');
      const row = list.children[i];
      row?.setAttribute('aria-selected', true);
      row?.scrollIntoView({ block: 'nearest' });
      cur.setAttribute('aria-activedescendant', row?.id ?? '');
      active = i;
    };

    const option = (name, i) => {
      const x = document.createElement('li');
      x.id = `repo_row_${i}`;
      x.setAttribute('role', 'option');
      x.textContent = name;
      return x;
    };

    const show = (input, query) => {
      cur = input;
      mark(-1);

      const q = query.toLowerCase();
      list.replaceChildren(...names.filter(x => x.toLowerCase().includes(q)).map(option));
      input.parentNode.append(list);
      list.hidden = !list.children.length;
      input.setAttribute('aria-expanded', !list.hidden);
    };

    const close = () => {
      mark(-1);
      list.hidden = true;
      cur.setAttribute('aria-expanded', false);
    };

    const pick = x => {
      cur.value = x.textContent;
      close();
      update();
    };

    for (const input of f.repo) {
      // a finished pick is no filter: the list offers the other repos too
      const open = () => show(input, isRepo(input.value) ? '' : input.value);

      input.addEventListener('focus', open);
      input.addEventListener('click', open);
      input.addEventListener('input', () => show(input, input.value));
      input.addEventListener('blur', close);

      input.addEventListener('keydown', e => {
        if (e.key === 'Escape') close();
        if (e.key === 'Enter' && active >= 0) pick(list.children[active]);
        if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;

        e.preventDefault();
        if (list.hidden) return open();

        const n = list.children.length;
        const next = e.key === 'ArrowDown' ? active + 1 : (active < 0 ? n : active) - 1;
        mark((next + n) % n);
      });
    }

    // the input keeps the focus, so only a click elsewhere blurs it and closes the list
    list.addEventListener('mousedown', e => e.preventDefault());

    // prevented as the list sits in a label, which would pass the click on to the input
    list.addEventListener('click', e => {
      e.preventDefault();
      const x = e.target.closest('li');
      if (x) pick(x);
    });

    // click, not input: picking the period that is already on is a choice too, widths are buttons
    form.addEventListener('click', e => {
      if (e.target.name === 'period') periodTouched = true;

      if (e.target.dataset.width) {
        f.width.value = e.target.dataset.width;
        update();
      }
    });

    form.addEventListener('input', e => {
      if (e.target.name === 'card' && !periodTouched) f.period.value = defaultPeriod();
      update();
    });

    form.addEventListener('submit', e => e.preventDefault());
    update();
  };

  // execCommand and not navigator.clipboard: that one is https only, ghstats often runs on http
  document.addEventListener('click', e => {
    const btn = e.target.closest('[data-copy]');
    if (!btn) return;

    getSelection().selectAllChildren(btn.closest('.card').querySelector('pre'));
    document.execCommand('copy');
    btn.textContent = 'Copied';
    setTimeout(() => {
      btn.textContent = 'Copy';
    }, 1500);
  });
})();
