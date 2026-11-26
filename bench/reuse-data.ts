/** The reuse benchmark's data, requests and ground truth (shared by bench/reuse-workload.ts and bench/claude-code-workload.ts). */
// ---------------------------------------------------------------- data and ground truth

export function rng(seed: number) { let s = seed >>> 0; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32); }
export const REGIONS = ['east', 'west', 'south'];
export const MONTHS = ['2026-01', '2026-02', '2026-03', '2026-04', '2026-05', '2026-06', '2026-07', '2026-08'];
export const VENDORS = ['acme', 'globex', 'initech', 'umbrella', 'hooli', 'stark'];

function sales() {
  const r = rng(42); const rows: { month: string; region: string; amount: number }[] = [];
  for (const m of MONTHS) for (const g of REGIONS) {
    const n = 9 + Math.floor(r() * 8);
    for (let i = 0; i < n; i++) rows.push({ month: m, region: g, amount: Math.round((20 + r() * 480) * 100) / 100 });
  }
  return rows;
}
function invoices() {
  const r = rng(7); const rows: { vendor: string; invoice_no: string; amount: number; po_amount: number }[] = [];
  for (const v of VENDORS) {
    const n = 10 + Math.floor(r() * 6);
    for (let i = 0; i < n; i++) {
      const po = Math.round((100 + r() * 4900) * 100) / 100;
      const off = r() < 0.2 ? 1 + (r() < 0.5 ? -1 : 1) * (0.03 + r() * 0.1) : 1 + (r() - 0.5) * 0.02;   // most within 1%, some 3-13% off
      rows.push({ vendor: v, invoice_no: `${v.slice(0, 3).toUpperCase()}-${1000 + i}`, amount: Math.round(po * off * 100) / 100, po_amount: po });
      if (r() < 0.12) rows.push({ ...rows[rows.length - 1] });                                           // a duplicate
    }
  }
  return rows;
}
export const SALES = sales(); export const INVOICES = invoices();

const median = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const p90 = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return s[Math.ceil(0.9 * s.length) - 1]; };   // nearest rank
const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
const r2 = (x: number) => Math.round(x * 100) / 100;

export function reportTruth(month: string) {
  return REGIONS.map((g) => { const xs = SALES.filter((s) => s.month === month && s.region === g).map((s) => s.amount);
    return { region: g, median: r2(median(xs)), p90: r2(p90(xs)), mean: r2(mean(xs)) }; });
}
export function invoiceTruth(vendor: string) {
  const rows = INVOICES.filter((i) => i.vendor === vendor);
  const counts = new Map<string, number>(); for (const i of rows) counts.set(i.invoice_no, (counts.get(i.invoice_no) ?? 0) + 1);
  return { duplicates: [...counts].filter(([, n]) => n > 1).map(([k]) => k).sort(),
           mismatched: [...new Set(rows.filter((i) => Math.abs(i.amount - i.po_amount) / i.po_amount > 0.02).map((i) => i.invoice_no))].sort() };
}

// ---------------------------------------------------------------- the workload

export type Task = { family: 'report' | 'invoices' | 'one-off'; input: string; check: (result: any) => boolean; truth: unknown };
const close = (a: any, b: number) => typeof Number(a) === 'number' && Math.abs(Number(a) - b) <= 0.011;
const sameSet = (a: any, b: string[]) => Array.isArray(a) && JSON.stringify([...new Set(a.map(String))].sort()) === JSON.stringify(b);

const report = (month: string, phrasing: number): Task => {
  const truth = reportTruth(month);
  const asks = [
    `Sales report for ${month}: for each region, the median, 90th percentile and mean order amount.`,
    `Can you do the ${month} numbers? Per region: median, p90 and average order amount.`,
    `Monthly order stats please, ${month}: median / p90 / mean order value by region.`,
  ];
  return { family: 'report', truth,
    input: `${asks[phrasing % 3]} Use the nearest-rank 90th percentile; round to 2 decimals. Put [{region, median, p90, mean}] for every region in result.`,
    check: (res) => Array.isArray(res) && truth.every((t) => { const x = res.find((y: any) => String(y?.region).toLowerCase() === t.region);
      return x && close(x.median, t.median) && close(x.p90, t.p90) && close(x.mean, t.mean); }) };
};
const invoiceCheck = (vendor: string, phrasing: number): Task => {
  const truth = invoiceTruth(vendor);
  const asks = [
    `Check ${vendor}'s invoices: which invoice numbers appear more than once, and which invoices are more than 2% off their PO amount?`,
    `Reconcile the invoices from ${vendor} against their POs. Flag duplicate invoice numbers and anything where the amount differs from the PO by over 2%.`,
  ];
  return { family: 'invoices', truth, input: `${asks[phrasing % 2]} Put {duplicates: [invoice_no], mismatched: [invoice_no]} in result.`,
    check: (res) => sameSet(res?.duplicates, truth.duplicates) && sameSet(res?.mismatched, truth.mismatched) };
};
function mostOrders(month: string) {
  const c: Record<string, number> = {}; for (const s of SALES.filter((x) => x.month === month)) c[s.region] = (c[s.region] ?? 0) + 1;
  return Object.entries(c).sort((a, b) => b[1] - a[1])[0][0];
}
export const ONE_OFFS: Task[] = [
  { family: 'one-off', truth: 397.8, input: 'What is 17% of 2,340? Put the number in result.', check: (r) => close(r, 397.8) },
  { family: 'one-off', truth: 37, input: 'Convert 98.6°F to Celsius. Put the number in result.', check: (r) => close(r, 37) },
  { family: 'one-off', truth: mostOrders('2026-03'), input: 'Which region had the most orders in 2026-03? Put the region name in result.',
    check: (r) => String(r).toLowerCase().trim() === mostOrders('2026-03') },
  { family: 'one-off', truth: INVOICES.filter((i) => i.vendor === 'acme').length, input: 'How many invoices does acme have in total (count every row)? Put the number in result.',
    check: (r) => Number(typeof r === 'object' && r ? Object.values(r)[0] : r) === INVOICES.filter((i) => i.vendor === 'acme').length },
];

export function workload(): Task[] {
  const reports = MONTHS.map((m, i) => report(m, i));
  const checks = VENDORS.map((v, i) => invoiceCheck(v, i));
  const order = 'R I O R I R O I R I R O I R I R O R';   // 8 R, 6 I, 4 O
  let ri = 0, ii = 0, oi = 0;
  return order.split(' ').map((k) => (k === 'R' ? reports[ri++] : k === 'I' ? checks[ii++] : ONE_OFFS[oi++]));
}

