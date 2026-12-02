/* CoRadix — school marks improvement graph.
   Usage: SchoolGraph.render(containerElement, rowsFromSchoolCollection)
   Rows are the students/{uid}/school documents. Only kind === 'marks' rows are used.
   Shows: a line graph (overall + each subject, exam by exam) and a "previous → current" table. */
(function () {
  const PALETTE = ['#e11d48', '#d97706', '#16a34a', '#7c3aed', '#0891b2', '#db2777', '#65a30d', '#ea580c'];
  const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const mk = (tag, cls, txt) => { const e = document.createElement(tag); if (cls) e.className = cls; if (txt != null) e.textContent = txt; return e; };
  const ms = r => {
    if (r.date) { const t = new Date(r.date + 'T00:00:00').getTime(); if (!isNaN(t)) return t; }
    if (r.createdAt && typeof r.createdAt.toMillis === 'function') return r.createdAt.toMillis();
    return 0;
  };
  const pct = r => Number(r.score) / Number(r.max) * 100;
  const r1 = n => Math.round(n * 10) / 10;

  function build(rows) {
    const byExam = new Map();
    rows.forEach(r => {
      const name = String(r.title || r.note || 'Exam').trim() || 'Exam', key = name.toLowerCase();
      if (!byExam.has(key)) byExam.set(key, { name, t: Infinity, rows: [] });
      const e = byExam.get(key); e.rows.push(r); e.t = Math.min(e.t, ms(r));
    });
    const exams = [...byExam.values()].sort((a, b) => a.t - b.t);
    exams.forEach(e => {
      e.sub = new Map(); let s = 0, m = 0;
      e.rows.forEach(r => {
        s += Number(r.score); m += Number(r.max);
        const k = String(r.subject || 'General').trim() || 'General';
        const o = e.sub.get(k) || { s: 0, m: 0 }; o.s += Number(r.score); o.m += Number(r.max); e.sub.set(k, o);
      });
      e.overall = m > 0 ? s / m * 100 : 0;
      e.sub.forEach(o => { o.p = o.m > 0 ? o.s / o.m * 100 : 0; });
    });
    return exams;
  }

  function chart(exams) {
    const W = 600, H = 250, L = 34, R = 14, T = 18, B = 44;
    const x = i => exams.length === 1 ? L + (W - L - R) / 2 : L + i * (W - L - R) / (exams.length - 1);
    const y = p => T + (100 - Math.max(0, Math.min(100, p))) * (H - T - B) / 100;
    let s = `<svg viewBox="0 0 ${W} ${H}" style="width:100%;height:auto;display:block;">`;
    [0, 25, 50, 75, 100].forEach(v => { s += `<line x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}" stroke="#e5e7eb"/><text x="${L - 6}" y="${y(v) + 4}" font-size="10" fill="#6b7280" text-anchor="end">${v}</text>`; });
    const subjects = [...new Set(exams.flatMap(e => [...e.sub.keys()]))];
    subjects.forEach((sub, si) => {
      const col = PALETTE[si % PALETTE.length], pts = exams.map((e, i) => e.sub.has(sub) ? [x(i), y(e.sub.get(sub).p), e.sub.get(sub).p, e.name] : null).filter(Boolean);
      if (pts.length > 1) s += `<polyline points="${pts.map(p => p[0] + ',' + p[1]).join(' ')}" fill="none" stroke="${col}" stroke-width="1.6" stroke-opacity=".75"/>`;
      pts.forEach(p => { s += `<circle cx="${p[0]}" cy="${p[1]}" r="3" fill="${col}"><title>${esc(sub)} · ${esc(p[3])}: ${r1(p[2])}%</title></circle>`; });
    });
    if (exams.length > 1) s += `<polyline points="${exams.map((e, i) => x(i) + ',' + y(e.overall)).join(' ')}" fill="none" stroke="#0057ff" stroke-width="3"/>`;
    exams.forEach((e, i) => {
      s += `<circle cx="${x(i)}" cy="${y(e.overall)}" r="5" fill="#0057ff"><title>Overall · ${esc(e.name)}: ${r1(e.overall)}%</title></circle><text x="${x(i)}" y="${y(e.overall) - 9}" font-size="11" font-weight="700" fill="#1c1c1e" text-anchor="middle">${Math.round(e.overall)}%</text>`;
      const nm = e.name.length > 14 ? e.name.slice(0, 13) + '…' : e.name;
      s += `<text x="${x(i)}" y="${H - 22}" font-size="10" fill="#6b7280" text-anchor="middle">${esc(nm)}</text>`;
    });
    s += '</svg>';
    let lg = '<div style="display:flex;flex-wrap:wrap;gap:.3rem .8rem;font-size:.72rem;margin-top:.3rem;"><span><b style="color:#0057ff">━</b> Overall</span>';
    subjects.forEach((sub, si) => { lg += `<span><b style="color:${PALETTE[si % PALETTE.length]}">●</b> ${esc(sub)}</span>`; });
    return s + lg + '</div>';
  }

  function delta(d) {
    const v = r1(d);
    if (v > 0) return `<b style="color:#15803d">▲ +${v}</b>`;
    if (v < 0) return `<b style="color:#b91c1c">▼ ${v}</b>`;
    return '<b style="color:#6b7280">● 0</b>';
  }

  function render(container, allRows) {
    container.textContent = '';
    const rows = (allRows || []).filter(r => r.kind === 'marks' && Number(r.max) > 0 && r.score !== '' && r.score != null && !isNaN(Number(r.score)));
    if (!rows.length) { container.appendChild(mk('div', '', 'No school marks yet, so there is no graph. Add marks after each exam and the improvement graph appears here.')).style.cssText = 'font-size:.82rem;color:#6b7280;'; return; }
    const types = [...new Set(rows.map(r => r.examType).filter(Boolean))];
    // Compare like with like: when exams have a type, start with the type of the most recent exam (Term vs Term, Assessment vs Assessment)
    let filter = container._sgFilter;
    if (!filter) { const latest = rows.slice().sort((a, b) => ms(b) - ms(a)).find(r => r.examType); filter = latest ? latest.examType : 'All'; }
    if (filter !== 'All' && !types.includes(filter)) filter = 'All';
    if (types.length > 0) {
      const chips = mk('div'); chips.style.cssText = 'display:flex;gap:.4rem;margin-bottom:.6rem;flex-wrap:wrap;';
      ['All', ...types].forEach(t => {
        const b = mk('button', '', t === 'All' ? 'All exams' : t + ' exams'); b.type = 'button';
        b.style.cssText = 'border:1.5px solid ' + (t === filter ? '#0057ff' : '#d1d5db') + ';background:' + (t === filter ? '#0057ff' : '#fff') + ';color:' + (t === filter ? '#fff' : '#374151') + ';border-radius:999px;padding:.3rem .8rem;font-size:.75rem;font-weight:700;cursor:pointer;font-family:inherit;';
        b.onclick = () => { container._sgFilter = t; render(container, allRows); };
        chips.appendChild(b);
      });
      container.appendChild(chips);
    }
    const use = filter === 'All' ? rows : rows.filter(r => r.examType === filter);
    const exams = build(use);
    const box = mk('div');
    const cur = exams[exams.length - 1], prev = exams.length > 1 ? exams[exams.length - 2] : null;
    let head = `<div style="display:flex;gap:.5rem;flex-wrap:wrap;margin-bottom:.6rem;"><span style="background:#eef3ff;border-radius:8px;padding:.3rem .7rem;font-size:.8rem;"><b>${esc(cur.name)}</b>: ${r1(cur.overall)}%</span>`;
    if (prev) head += `<span style="background:#f3f4f6;border-radius:8px;padding:.3rem .7rem;font-size:.8rem;">Previous (${esc(prev.name)}): ${r1(prev.overall)}%</span><span style="background:#f3f4f6;border-radius:8px;padding:.3rem .7rem;font-size:.8rem;">Change ${delta(cur.overall - prev.overall)} points</span>`;
    head += '</div>';
    let msg = '';
    if (prev) {
      const d = cur.overall - prev.overall;
      msg = d > 0.05 ? `📈 Improved by ${r1(d)} points since ${esc(prev.name)}. Well done!` : d < -0.05 ? `📉 Down by ${r1(-d)} points since ${esc(prev.name)}. Look at the subjects below to see where.` : `➡️ Same overall percentage as ${esc(prev.name)}.`;
    } else msg = '🌱 This is the first exam recorded. From the next exam on, you will see the improvement here.';
    box.innerHTML = head + `<div style="font-size:.85rem;margin-bottom:.5rem;">${msg}</div>` + chart(exams);
    if (prev) {
      let t = '<div style="overflow-x:auto;margin-top:.7rem;"><table style="width:100%;border-collapse:collapse;font-size:.8rem;"><thead><tr style="text-align:left;border-bottom:1.5px solid #e5e7eb;"><th style="padding:.35rem .4rem;">Subject</th><th>Previous</th><th>Current</th><th>Change</th></tr></thead><tbody>';
      let any = false;
      [...cur.sub.keys()].sort().forEach(sub => {
        let before = null;
        for (let i = exams.length - 2; i >= 0; i--) if (exams[i].sub.has(sub)) { before = exams[i]; break; }
        if (!before) return; any = true;
        const a = before.sub.get(sub).p, b = cur.sub.get(sub).p;
        t += `<tr style="border-bottom:1px solid #f1f1f1;"><td style="padding:.35rem .4rem;font-weight:600;">${esc(sub)}</td><td>${r1(a)}% <span style="color:#9ca3af;font-size:.7rem;">${esc(before.name)}</span></td><td>${r1(b)}%</td><td>${delta(b - a)}</td></tr>`;
      });
      t += '</tbody></table></div>';
      if (any) box.insertAdjacentHTML('beforeend', t);
    }
    container.appendChild(box);
  }

  window.SchoolGraph = { render };
})();
