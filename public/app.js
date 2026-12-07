// Minimal no-build dashboard for the ledgerline API.
const $ = (sel) => document.querySelector(sel);
const esc = (s) =>
  String(s).replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );

function fmt(minor, currency) {
  const v = BigInt(minor);
  const neg = v < 0n;
  const s = (neg ? -v : v).toString().padStart(3, '0');
  const whole = s.slice(0, -2).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${neg ? '-' : ''}${whole}.${s.slice(-2)} ${currency}`;
}

function toMinor(major) {
  const m = /^(\d+)(?:\.(\d{1,2}))?$/.exec(major.trim());
  if (!m) throw new Error('amount must look like 12 or 12.50');
  return (BigInt(m[1]) * 100n + BigInt((m[2] ?? '').padEnd(2, '0'))).toString();
}

async function api(path, init) {
  const res = await fetch(path, {
    ...init,
    headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
  });
  const body = await res.json();
  if (!res.ok) throw new Error(body.error?.message ?? res.statusText);
  return body;
}

let accounts = [];

async function refresh() {
  const [tb, accs, txs] = await Promise.all([
    api('/reports/trial-balance'),
    api('/accounts'),
    api('/transactions?limit=15'),
  ]);
  accounts = accs.data;

  $('#trial').innerHTML =
    tb.data
      .map(
        (r) => `<div><span class="pill">${esc(r.currency)}</span>
          <strong>${fmt(r.totalDebits, r.currency)}</strong>
          <span class="${r.balanced ? 'ok' : 'bad'}">${r.balanced ? 'debits = credits ✓' : 'OUT OF BALANCE'}</span></div>`,
      )
      .join('') || '<p>No postings yet. Run <code>npm run seed</code>.</p>';

  $('#accounts').innerHTML = accounts
    .map(
      (
        a,
      ) => `<tr><td>${esc(a.code)}${a.status === 'closed' ? ' <span class="pill">closed</span>' : ''}<br><small>${esc(a.name)}</small></td>
        <td>${esc(a.type)}</td><td class="num">${fmt(a.balance.normal, a.currency)}</td></tr>`,
    )
    .join('');

  const options = accounts
    .filter((a) => a.status === 'open')
    .map((a) => `<option value="${a.id}">${esc(a.code)} (${a.currency})</option>`)
    .join('');
  for (const name of ['debit', 'credit']) {
    const sel = document.querySelector(`select[name=${name}]`);
    const prev = sel.value;
    sel.innerHTML = options;
    if (prev) sel.value = prev;
  }

  $('#txs').innerHTML = txs.data
    .map(
      (t) => `<tr><td>${new Date(t.effectiveAt).toLocaleString()}</td>
        <td>${esc(t.description)}${t.reversedBy ? ' <span class="pill">reversed</span>' : ''}${t.reversesId ? ' <span class="pill">reversal</span>' : ''}</td>
        <td>${t.postings
          .map(
            (
              p,
            ) => `<div><span class="${p.direction === 'debit' ? 'dr' : 'cr'}">${p.direction === 'debit' ? 'Dr' : 'Cr'}</span>
              ${esc(p.accountCode)} <span class="num">${fmt(p.amount, p.currency)}</span></div>`,
          )
          .join('')}</td>
        <td>${!t.reversedBy && !t.reversesId ? `<button class="link" data-reverse="${t.id}">reverse</button>` : ''}</td></tr>`,
    )
    .join('');
}

$('#transfer').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  const msg = $('#msg');
  try {
    const amount = toMinor(String(f.get('amount')));
    await api('/transactions', {
      method: 'POST',
      headers: { 'idempotency-key': crypto.randomUUID() },
      body: JSON.stringify({
        description: f.get('description'),
        postings: [
          { accountId: f.get('debit'), direction: 'debit', amount },
          { accountId: f.get('credit'), direction: 'credit', amount },
        ],
      }),
    });
    msg.className = 'ok';
    msg.textContent = 'Posted.';
    e.target.reset();
    await refresh();
  } catch (err) {
    msg.className = 'bad';
    msg.textContent = err.message;
  }
});

document.addEventListener('click', async (e) => {
  const id = e.target?.dataset?.reverse;
  if (!id) return;
  try {
    await api(`/transactions/${id}/reverse`, { method: 'POST', body: '{}' });
    await refresh();
  } catch (err) {
    alert(err.message);
  }
});

refresh();
setInterval(refresh, 5000);
