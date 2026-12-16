/* CC Usage core: pure BCA-style combined-limit math. No DOM, no globals (HIST / txHistory / CONFIG_ITEMS),
   no clock: the caller passes `today` ('YYYY-MM-DD', local) and pre-normalised rows, so it is unit-testable in Node.
   Dates are split as strings, never parsed with new Date('YYYY-MM-DD') (that is UTC and shifts the day). */
const CCUsageCore = (() => {
  const CICILAN_RE = /CICILAN\b.*?\bKE\s*0*(\d{1,3})\s*DARI\s*0*(\d{1,3})/i; // "IPHONE CICILAN KE 1 DARI 12"
  const LEGACY_RE = /\((\d{1,3})\/(\d{1,3})\)\s*$/;                           // old in-app rows "Laptop (3/6)"
  const POKOK_RE = /\[pokok:(\d+)\]/i;                                         // principal tag written into notes
  // Rows the old recurring system generated after the numbered ones ("Sun Yoga (Installment)"): they carry no X.
  const CONT_RE = /\(\s*installment\s*\)\s*$/i;

  const pad = n => (n < 10 ? '0' + n : '' + n);
  const iso = (y, m0, d) => y + '-' + pad(m0 + 1) + '-' + pad(d);
  const parts = s => [+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10)];
  const lc = s => String(s || '').toLowerCase();
  const dayNum = s => Date.UTC(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10)) / 86400000;

  function dim(y, m0) {
    if (m0 === 1) return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0 ? 29 : 28;
    return [3, 5, 8, 10].includes(m0) ? 30 : 31;
  }
  // billingDate 0/missing means "calendar month", i.e. the cycle ends on the last day.
  const bdEff = bd => (bd >= 1 ? bd : 31);
  // Same rule as applyBillingCycle: a day after the billing day belongs to the next cycle.
  const cycleIdx = (y, m0, d, bd) => y * 12 + m0 + (d > bd ? 1 : 0);
  const endDay = (idx, bd) => Math.min(bd, dim(Math.floor(idx / 12), idx % 12));

  function dayAfter(s) {
    const [y, m0, d] = parts(s);
    if (d < dim(y, m0)) return iso(y, m0, d + 1);
    return m0 === 11 ? iso(y + 1, 0, 1) : iso(y, m0 + 1, 1);
  }

  function cycleRange(idx, bd) {
    const prev = idx - 1;
    const prevEnd = iso(Math.floor(prev / 12), prev % 12, endDay(prev, bd));
    return { start: dayAfter(prevEnd), end: iso(Math.floor(idx / 12), idx % 12, endDay(idx, bd)) };
  }

  function parseInstallment(tx) {
    const s = String(tx || '');
    let m = s.match(CICILAN_RE);
    if (!m) m = s.match(LEGACY_RE);
    if (!m) return null;
    const x = +m[1], y = +m[2];
    if (!(x >= 1 && x <= y && y <= 60)) return null;
    return { x, y, normName: cleanName(s.replace(m[0], ' ')) };
  }

  function cleanName(str) {
    return str.toUpperCase().replace(/[,\-–:]+/g, ' ').replace(/\s+/g, ' ').trim() || 'CICILAN';
  }

  const bdOf = (bdByPm, pm) => bdEff((bdByPm || {})[lc(pm)] || 0);
  const curIdxOf = (today, bd) => { const [y, m0, d] = parts(today); return cycleIdx(y, m0, d, bd); };

  // The group's cards' rows in the shape computeCCUsage wants: the sheet rows (histOpex: {y, m 0-based, d, pm, tx,
  // exp|inc, ...}) plus local rows the sheet data does not have yet (txHistory: {date, tx, amount, type, pm,
  // fromPm, toPm, synced, ...}). `ref` says where a row came from ('hist-opex' / 'local-opex' + index).
  // Future-dated rows are left out. Amounts are IDR; `kind` carries the direction.
  // sheetLoadedAt: ms timestamp of the last full sheet load (0 = unknown or failed: every synced local row is kept).
  function normalizeRows({ histOpex, txHistory, pmSet, today, sheetLoadedAt = 0 }) {
    const rows = [];
    const rowIso = r => (r.date ? String(r.date).slice(0, 10) : iso(r.y, r.m, r.d));
    const push = (date, pm, kind, amount, r, source, idx) => {
      if (!(amount > 0) || date > today) return;
      rows.push({ date, pm, kind, amount, tx: r.tx || '', notes: r.notes || '', cat: r.cat || r.category || '', ref: { source, idx } });
    };
    // Count-based ghost matching (same idea as _reconcileUnsyncedWithSheet): a local row whose twin is already in
    // histOpex must not be counted twice. The signature includes the card, so an identical row on a cash card
    // or another account never hides a credit-card row.
    const sig = (y, m0, d, tx, amount, income, pm) => `${y}-${m0}|${d}|${lc(tx)}|${amount || 0}|${income ? 'i' : 'e'}|${lc(pm)}`;
    const sheetCounts = {};
    histOpex.forEach((r, i) => {
      const income = (r.inc || 0) > 0 && !(r.exp || 0);
      const k = sig(r.y, r.m, r.d, r.tx, income ? r.inc : r.exp, income, r.pm);
      sheetCounts[k] = (sheetCounts[k] || 0) + 1;
      if (!pmSet.has(lc(r.pm))) return;
      if ((r.exp || 0) > 0) push(rowIso(r), r.pm, 'charge', r.exp, r, 'hist-opex', i);
      else if ((r.inc || 0) > 0) push(rowIso(r), r.pm, 'credit', r.inc, r, 'hist-opex', i);
    });
    // A local row's id is its save time (Date.now()); the sheet gives the row its own UUID, so ids never match. An edit
    // made on another device (e.g. converting a charge to an installment) changes the sheet row's signature, so the
    // signature match below cannot see this device's stale copy. A synced row saved before the sheet history was last
    // loaded is already in (or was edited/deleted in) that load, so the sheet is authoritative for it.
    const used = {};
    txHistory.forEach((h, i) => {
      if (!h.date) return;
      if (h.synced && +h.id < sheetLoadedAt) return;
      const date = String(h.date).slice(0, 10);
      // Synced rows are not skipped outright: a row saved for an earlier month is `synced` but that month is
      // not reloaded into histOpex until the next full load. Counting by signature keeps it once either way.
      const [y, m, d] = date.split('-');
      const isTransfer = h.type === 'transfer';
      // A transfer is matched on its expense leg (the From card).
      const key = sig(+y, +m - 1, +d, h.tx, h.amount, h.type === 'income', isTransfer ? h.fromPm : h.pm);
      used[key] = (used[key] || 0) + 1;
      if ((sheetCounts[key] || 0) >= used[key]) return;
      if (isTransfer) {
        if (pmSet.has(lc(h.toPm))) push(date, h.toPm, 'credit', h.amount, h, 'local-opex', i);
        if (pmSet.has(lc(h.fromPm))) push(date, h.fromPm, 'charge', h.amount, h, 'local-opex', i);
        return;
      }
      if (!pmSet.has(lc(h.pm))) return;
      push(date, h.pm, h.type === 'income' ? 'credit' : 'charge', h.amount, h, 'local-opex', i);
    });
    return rows;
  }

  // Rows must be charges on the group's PMs dated <= today. Installment rows are ALSO regular charges
  // for the statement/unbilled buckets (they are billed amounts); this only derives the locked principal.
  //
  // Real ledgers are messy, so rows are placed chronologically into series *instances*:
  //  - a numbered row (X of Y) joins the instance of the same name whose last number is X-1 (same
  //    monthly amount wins a tie), otherwise it starts a new instance. Two purchases that share a
  //    name ("Train (1/3)" twice) therefore stay two series instead of being merged.
  //  - an "(Installment)" row (no number) is the next instalment of the open instance of that name.
  function buildSeries(rows, group, today, bdByPm) {
    const closed = group.closedSeries || [];
    const charges = rows.map((r, i) => ({ r, i })).filter(e => e.r.kind === 'charge')
      .sort((a, b) => a.r.date.localeCompare(b.r.date) || a.i - b.i).map(e => e.r);
    const inst = [];
    const place = (s, r, x) => { s.rows.push(r); s.xs.push(x); if (x >= s.xMax) { s.xMax = x; s.last = r; } };
    // Same amount as the series' last instalment wins; otherwise the most recently active one.
    const pick = (pool, r) => {
      if (!pool.length) return null;
      const same = pool.filter(s => s.last.amount === r.amount);
      return (same.length ? same : pool).reduce((a, b) => (b.last.date > a.last.date ? b : a));
    };
    charges.forEach(r => {
      const p = parseInstallment(r.tx);
      if (p) {
        const same = inst.filter(s => s.name === p.normName && s.y === p.y);
        // The same instalment entered twice within a few days is one instalment recorded twice (a real
        // double charge still shows up in the cycle's spending, but it must not start a second series).
        const twin = same.find(s => s.rows.some((q, i) => s.xs[i] === p.x && q.amount === r.amount && Math.abs(dayNum(q.date) - dayNum(r.date)) <= 3));
        if (twin) { place(twin, r, p.x); return; }
        const free = same.filter(s => !s.xs.includes(p.x));
        const next = free.filter(s => s.xMax === p.x - 1);
        // Earlier numbers that were never recorded: attach to a series that is behind this number.
        const behind = p.x > 1 ? free.filter(s => s.xMax > 0 && s.xMax < p.x - 1) : [];
        // A number below the highest recorded one (same-day order, a late entry): join the series it fits,
        // judged by the monthly amount (the last instalment may differ by rounding, at most Y).
        const fill = free.filter(s => s.xMax > p.x && s.rows.some(q => Math.abs(q.amount - r.amount) <= s.y));
        let pool = next;
        if (!pool.length) pool = behind;
        if (!pool.length) pool = fill;
        const target = pick(pool, r);
        if (target) { place(target, r, p.x); return; }
        const fresh = { name: p.normName, y: p.y, rows: [], xs: [], xMax: 0, last: null };
        inst.push(fresh);
        place(fresh, r, p.x);
      } else if (CONT_RE.test(r.tx)) {
        const open = inst.filter(s => s.name === cleanName(r.tx.replace(CONT_RE, ' ')) && s.xMax < s.y);
        const target = pick(open, r);
        if (target) place(target, r, target.xMax + 1);
      }
    });

    const seen = {};
    inst.forEach(s => { const k = s.name + '|' + s.y; seen[k] = (seen[k] || 0) + 1; s.base = k; s.n = seen[k]; });
    return inst.map(s => {
      const key = s.n > 1 ? `${s.base}#${s.n}` : s.base;
      const lastRow = s.last, a = lastRow.amount;
      let P = null;
      s.rows.some(r => { const m = String(r.notes || '').match(POKOK_RE); if (m) P = +m[1]; return !!m; });
      // The latest non-empty transaction note tells same-named purchases apart ("Halle - Frankfurt").
      const note = s.rows.slice().reverse().map(r => String(r.notes || '').replace(POKOK_RE, '').trim()).find(Boolean) || '';
      const m = P ? Math.round(P / s.y) : 0;
      const isClosed = closed.includes(key);
      let remaining;
      if (s.xMax >= s.y || isClosed) remaining = 0;
      else if (P) remaining = Math.max(0, P - m * s.xMax);
      else remaining = a * (s.y - s.xMax);
      const nextX = s.xMax + 1;
      let nextAmount = P ? m : a;
      if (P && nextX === s.y) nextAmount = Math.max(0, P - m * (s.y - 1));
      const lastBd = bdOf(bdByPm, lastRow.pm);
      const prevStart = cycleRange(curIdxOf(today, lastBd) - 1, lastBd).start;
      return {
        key, name: s.name, y: s.y, xMax: s.xMax, amount: a, principal: P, remaining: Math.round(remaining), note,
        nextX, nextAmount: Math.round(nextAmount), lastDate: lastRow.date, pm: lastRow.pm, cat: lastRow.cat || '',
        ambiguous: seen[s.base] > 1, stale: s.xMax < s.y && lastRow.date < prevStart, closed: isClosed,
        // Every row of the series with its instalment number (the page uses them to show payments per cycle).
        entries: s.rows.map((r, i) => ({ row: r, x: s.xs[i] }))
      };
    });
  }

  // ── Estimated interest (BCA rule, derived from real statements)
  // Paying the whole previous statement by its due date = no interest and a grace period for new spending. Otherwise
  // BCA charges interest on the whole outstanding balance (previous statement + new spending, minus payments) from
  // the statement date on. Daily rate = monthly rate / 30; charges and payments both count from the next day.
  // Fitted on the Oct/Nov 2026 BCA statements: 350,645 estimated vs 350,950 charged (0.09% off).
  const INTEREST_RE = /bunga|interest/i; // the bank's own interest row ("BIAYA BUNGA"): never part of the base
  const addDays = (s, n) => {
    const t = new Date(dayNum(s) * 86400000 + n * 86400000);
    return iso(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate());
  };
  // First date after `s` that falls on `day` of a month (clamped to the month's length).
  function nextDueDate(s, day) {
    const [y, m0] = parts(s);
    const c = iso(y, m0, Math.min(day, dim(y, m0)));
    if (c > s) return c;
    const y2 = m0 === 11 ? y + 1 : y, m2 = m0 === 11 ? 0 : m0 + 1;
    return iso(y2, m2, Math.min(day, dim(y2, m2)));
  }

  // Due date of the statement a charge lands on (statement date of its cycle, then the next dueDay).
  // Banks only convert a charge to an installment before this date.
  function statementDueDate(chargeDate, bd, dueDay) {
    const b = bdEff(bd || 0), [y, m0, d] = parts(chargeDate);
    return nextDueDate(cycleRange(cycleIdx(y, m0, d, b), b).end, dueDay);
  }

  // Turns a full-payment charge into installment 1 of `months`. `amount` is the whole purchase (principal).
  // The row is named "<tx> (1/N)" (the format parseInstallment reads) and the notes are left untouched: no [pokok:P]
  // tag any more, so CC Usage derives the remaining balance as monthly amount x instalments left (off by at most
  // N rupiah on the last instalment). Old rows that still carry a tag keep using it.
  function applyInstallment({ tx, notes, amount, nativeAmount, months }) {
    return {
      tx: `${tx} (1/${months})`,
      amount: Math.round(amount / months),
      nativeAmount: nativeAmount ? Math.round((nativeAmount / months) * 100) / 100 : nativeAmount,
      notes: String(notes || '')
    };
  }

  // state: off (not set up / mixed billing days) | none (no statement balance) | pending (before the due date) |
  //        ok (paid in full in time) | lost (not paid in full: interest accrues) | recorded (the bank's row is in)
  function estimateInterest(group, rows, cycles, today, bdByPm) {
    const off = { state: 'off', amount: 0, due: null, statementDate: null };
    const rate = +group.interestRate || 0, dueDay = Math.floor(+group.dueDay || 0);
    if (!(rate > 0) || !(dueDay >= 1 && dueDay <= 31) || !cycles.length) return off;
    if (!cycles.every(c => c.start === cycles[0].start)) return off;
    const bd = cycles[0].bd;
    const stmt = cycleRange(cycles[0].idx - 1, bd).end;           // the previous statement date
    const due = nextDueDate(stmt, dueDay);
    const res = (state, amount) => ({ state, amount: amount || 0, due, statementDate: stmt });
    const hasAnchor = !!group.anchorDate && group.anchorOutstanding != null;
    if (hasAnchor && group.anchorDate > stmt) return res('none');  // the opening balance sits inside this cycle
    const live = rows.filter(r => !(hasAnchor && r.date <= group.anchorDate));
    if (live.some(r => r.kind === 'charge' && r.date > stmt && INTEREST_RE.test(r.tx))) return res('recorded');
    let b = hasAnchor ? group.anchorOutstanding : 0;
    live.forEach(r => { if (r.date <= stmt) b += r.kind === 'credit' ? -r.amount : r.amount; });
    if (!(b > 0)) return res('none');
    if (today <= due) return res('pending');
    const paidInTime = live.filter(r => r.kind === 'credit' && r.date > stmt && r.date <= due).reduce((n, r) => n + r.amount, 0);
    if (paidInTime >= b) return res('ok');
    // Daily balance from the statement date through today, charges/payments effective from the next day.
    const ev = live.filter(r => r.date > stmt && !(r.kind === 'charge' && INTEREST_RE.test(r.tx)))
      .map(r => ({ d: addDays(r.date, 1), a: r.kind === 'credit' ? -r.amount : r.amount }))
      .sort((x, y) => x.d.localeCompare(y.d));
    const end = addDays(today, 1);
    let bal = b, last = stmt, total = 0;
    const tick = to => { const n = dayNum(to) - dayNum(last); if (n > 0) { total += Math.max(bal, 0) * rate / 100 / 30 * n; last = to; } };
    for (const e of ev) { if (e.d > end) break; tick(e.d); bal += e.a; }
    tick(end);
    return res('lost', Math.round(total));
  }

  function computeCCUsage(group, allRows, today, bdByPm) {
    const tempOk = group.tempLimit > 0 && !!group.tempLimitExpiry;
    const tempActive = tempOk && today <= group.tempLimitExpiry;
    const tempExpired = tempOk && today > group.tempLimitExpiry;
    const activeLimit = tempActive ? group.tempLimit : (+group.permanentLimit || 0);

    const pmSet = new Set((group.pms || []).map(lc));
    const rows = allRows.filter(r => pmSet.has(lc(r.pm)) && r.date <= today);
    const known = bdByPm || {};
    const missingPms = (group.pms || []).filter(p => !(lc(p) in known));
    const cycles = (group.pms || []).filter(p => lc(p) in known).map(pm => {
      const bd = bdOf(bdByPm, pm), idx = curIdxOf(today, bd);
      return { pm, bd, idx, start: cycleRange(idx, bd).start, end: cycleRange(idx, bd).end };
    });

    const hasAnchor = !!group.anchorDate && group.anchorOutstanding != null;
    let billedCharges = 0, unbilledCharges = 0, credits = 0;
    rows.filter(r => !(hasAnchor && r.date <= group.anchorDate)).forEach(r => {
      if (r.kind === 'credit') { credits += r.amount; return; }
      const [y, m0, d] = parts(r.date);
      const bd = bdOf(bdByPm, r.pm);
      if (cycleIdx(y, m0, d, bd) < curIdxOf(today, bd)) billedCharges += r.amount;
      else unbilledCharges += r.amount;
    });
    const cycleSpend = unbilledCharges;

    if (hasAnchor) {
      const [ty, tm] = parts(today);
      const earliest = cycles.length ? cycles.map(c => c.start).sort()[0] : iso(ty, tm, 1);
      const v = group.anchorOutstanding;
      if (v < 0) credits += -v;
      else if (group.anchorDate < earliest) billedCharges += v;
      else unbilledCharges += v;
    }

    const statementBalance = Math.max(0, billedCharges - credits);
    const excess = Math.max(0, credits - billedCharges);
    const unbilled = Math.max(0, unbilledCharges - excess);
    const overpayment = Math.max(0, excess - unbilledCharges);
    const series = buildSeries(rows, group, today, bdByPm);
    const installmentRemaining = series.reduce((n, s) => n + s.remaining, 0);
    const pendingAuth = group.pendingAuth || 0;
    const interest = estimateInterest(group, rows, cycles, today, bdByPm);
    const usedTotal = statementBalance + unbilled + installmentRemaining + pendingAuth - overpayment + interest.amount;
    const remaining = activeLimit - usedTotal;
    const sameCycle = cycles.every(c => c.start === cycles[0].start && c.end === cycles[0].end);

    return {
      activeLimit, tempActive, tempExpired,
      statementBalance: Math.round(statementBalance), unbilled: Math.round(unbilled),
      cycleSpend: Math.round(cycleSpend), installmentRemaining: Math.round(installmentRemaining),
      pendingAuth, overpayment: Math.round(overpayment), usedTotal: Math.round(usedTotal),
      remaining: Math.round(remaining), overLimit: remaining < 0,
      cycles, sameCycle, series, missingPms, interest
    };
  }

  // Rows whose own-PM cycle index equals idx (for the transaction list).
  function cycleRowsFor(rows, bdByPm, idx) {
    return rows.filter(r => {
      const [y, m0, d] = parts(r.date);
      return cycleIdx(y, m0, d, bdOf(bdByPm, r.pm)) === idx;
    });
  }

  // Spending by category for the donut: charges only, largest first. Rows that isInst() accepts form one
  // "installments" slice of their own, whatever their category; rows without a category become "Uncategorized".
  const INST_KEY = '__installments__';
  function categoryTotals(rows, isInst) {
    const sums = {};
    rows.forEach(r => {
      if (r.kind !== 'charge' || !(r.amount > 0)) return;
      const key = isInst && isInst(r) ? INST_KEY : (r.cat || 'Uncategorized');
      sums[key] = (sums[key] || 0) + r.amount;
    });
    return Object.keys(sums).map(key => ({ key, amount: Math.round(sums[key]) }))
      .sort((a, b) => b.amount - a.amount || a.key.localeCompare(b.key));
  }

  return { dim, bdEff, cycleIdx, endDay, dayAfter, cycleRange, parseInstallment, statementDueDate, applyInstallment, normalizeRows, buildSeries, computeCCUsage, cycleRowsFor, categoryTotals, INST_KEY };
})();
