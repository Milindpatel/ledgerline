/* global document */
// Wallet demo UI. No build step: plain ES modules talking to the wallet server's /api.
const $ = (sel) => document.querySelector(sel);
const esc = (s) =>
  String(s ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
const COLORS = { alice: '#3b5bdb', bob: '#e8590c', carol: '#2b8a3e' };

let current = 'alice';
let snapshot = null;

function money(minor, { sign = false } = {}) {
  const v = BigInt(minor);
  const neg = v < 0n;
  const s = (neg ? -v : v).toString().padStart(3, '0');
  const body = `$${s.slice(0, -2).replace(/\B(?=(\d{3})+(?!\d))/g, ',')}.${s.slice(-2)}`;
  if (neg) return `−${body}`;
  return sign ? `+${body}` : body;
}

function toCents(text) {
  const m = /^\s*(\d+)(?:\.(\d{1,2}))?\s*$/.exec(text ?? '');
  if (!m) return null;
  const cents = BigInt(m[1]) * 100n + BigInt((m[2] ?? '').padEnd(2, '0'));
  return cents > 0n ? cents : null;
}

function feeFor(cents) {
  const { bps, minimum } = snapshot.fee;
  const pct = (cents * BigInt(bps) + 5000n) / 10000n;
  return pct > BigInt(minimum) ? pct : BigInt(minimum);
}

function key() {
  return crypto.randomUUID();
}

async function api(path, { method = 'GET', body, idempotencyKey } = {}) {
  const headers = { accept: 'application/json' };
  if (body) headers['content-type'] = 'application/json';
  if (idempotencyKey) headers['idempotency-key'] = idempotencyKey;
  const res = await fetch(path, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const json = await res.json();
  if (!res.ok) {
    const err = new Error(json.error?.message ?? res.statusText);
    err.code = json.error?.code;
    throw err;
  }
  return json;
}

let toastTimer;
function toast(text, tone = '') {
  const el = $('#toast');
  el.textContent = text;
  el.className = `toast show ${tone}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.className = 'toast'), 5200);
}

const nameOf = (id) => snapshot.users.find((u) => u.id === id)?.name ?? id;

// ---------------------------------------------------------------- rendering
function renderPeople() {
  $('#people').innerHTML = snapshot.users
    .map(
      (u) => `<button class="person ${u.id === current ? 'active' : ''}" data-user="${u.id}">
        <div class="name"><span class="avatar" style="background:${COLORS[u.id] ?? '#555'}">${esc(u.name[0])}</span>${esc(u.name)}
          ${u.id === current ? '<span class="pill">you are here</span>' : ''}</div>
        <div class="bal">${money(u.balance)}</div>
        <div class="tag">Wallet balance</div>
      </button>`,
    )
    .join('');
}

function renderBooks() {
  const b = snapshot.books;
  const el = $('#books');
  el.className = `books ${b.allBalanced ? 'ok' : 'bad'}`;
  el.innerHTML = b.allBalanced
    ? `<strong>✓ Books balance</strong>${money(b.totalDebits)} debits = ${money(b.totalCredits)} credits`
    : `<strong>✗ Books out of balance</strong>${money(b.totalDebits)} debits vs ${money(b.totalCredits)} credits`;

  const holds = BigInt(b.heldForCustomers) + BigInt(b.feesEarned) === BigInt(b.toppedUp);
  $('#where').innerHTML = `
    <div><span>Topped up from cards</span><strong>${money(b.toppedUp)}</strong></div>
    <div><span>Held in wallets</span><strong>${money(b.heldForCustomers)}</strong></div>
    <div><span>Fees earned</span><strong>${money(b.feesEarned)}</strong></div>
    <div class="eq ${holds ? '' : 'bad'}">${money(b.toppedUp)} topped up = ${money(b.heldForCustomers)} in wallets + ${money(b.feesEarned)} in fees ${holds ? '✓' : '✗'}</div>`;
}

function renderSendForm() {
  $('#acting').textContent = `Send money as ${nameOf(current)}`;
  const others = snapshot.users.filter((u) => u.id !== current);
  const sel = $('#send-to');
  const keep = sel.value;
  sel.innerHTML = others.map((u) => `<option value="${u.id}">${esc(u.name)}</option>`).join('');
  if (others.some((u) => u.id === keep)) sel.value = keep;
  updateFeeLine();
}

function updateFeeLine() {
  const cents = toCents($('#send-amount').value);
  const pct = (snapshot.fee.bps / 100).toString();
  $('#fee-line').textContent = cents
    ? `Fee ${money(feeFor(cents))} (${pct}%, min ${money(snapshot.fee.minimum)}). ${nameOf(current)} pays ${money(cents + feeFor(cents))}.`
    : `Sending costs ${pct}%, minimum ${money(snapshot.fee.minimum)}.`;
}

function txTitle(t) {
  if (t.kind === 'topup') return 'Top-up from card';
  if (t.kind === 'send')
    return t.direction === 'out' ? `Sent to ${t.counterparty}` : `Received from ${t.counterparty}`;
  if (t.kind === 'undo') return t.description.replace(/^Undo: /, 'Undone: ');
  return t.description;
}

async function renderActivity() {
  $('#activity-title').textContent = `${nameOf(current)}'s activity`;
  const { data } = await api(`/api/users/${current}/activity`);
  if (!data.length) {
    $('#activity').innerHTML = '<li class="empty">No activity yet. Top up to get started.</li>';
    return;
  }
  $('#activity').innerHTML = data
    .map((t) => {
      const undone = Boolean(t.reversedBy);
      const canUndo = !undone && !t.reversesId && (t.kind === 'send' || t.kind === 'topup');
      const when = new Date(t.postedAt).toLocaleString([], {
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
      });
      const metaBits = [when];
      if (t.note) metaBits.push(`“${esc(t.note)}”`);
      if (t.fee !== '0') metaBits.push(`incl. ${money(t.fee)} fee`);
      return `<li>
        <div class="tx ${undone ? 'undone' : ''}">
          <span class="icon ${t.direction}">${t.kind === 'undo' ? '↺' : t.direction === 'in' ? '↓' : '↑'}</span>
          <div>
            <div class="title">${esc(txTitle(t))}${undone ? '<span class="pill">undone</span>' : ''}</div>
            <div class="meta">${metaBits.join(' · ')}
              ${canUndo ? `<button class="undo" data-undo="${t.id}">Undo</button>` : ''}</div>
          </div>
          <div class="amt ${t.direction}">${money(t.change, { sign: true })}
            ${t.runningBalance !== null ? `<small>bal ${money(t.runningBalance)}</small>` : ''}</div>
        </div>
        <details class="entry"><summary>Journal entry</summary>
          <table>${t.postings
            .map(
              (p) =>
                `<tr><td>${p.direction === 'debit' ? 'Dr' : 'Cr'}</td><td>${esc(p.account)}</td><td class="num">${money(p.amount)}</td></tr>`,
            )
            .join('')}</table>
        </details>
      </li>`;
    })
    .join('');
}

async function renderCalls() {
  const { data } = await api('/api/calls');
  $('#calls').innerHTML =
    data
      .slice(0, 8)
      .map(
        (c) => `<tr>
        <td><code>${esc(c.method)} ${esc(c.path.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, (id) => id.slice(0, 8) + '…'))}</code></td>
        <td><code>${esc(c.idempotencyKey ? c.idempotencyKey.slice(0, 22) + '…' : '')}</code></td>
        <td class="${c.status < 400 ? 'status-ok' : 'status-bad'}">${c.status}${c.error ? ` ${esc(c.error)}` : ''}${c.replayed ? ' replayed' : ''}</td>
        <td class="num">${c.ms}</td></tr>`,
      )
      .join('') || '<tr><td colspan="4" class="empty">No calls yet. Send or top up.</td></tr>';
}

async function refresh() {
  snapshot = await api('/api/state');
  renderPeople();
  renderBooks();
  renderSendForm();
  await Promise.all([renderActivity(), renderCalls()]);
}

// ---------------------------------------------------------------- actions
async function busy(form, fn) {
  const buttons = form.querySelectorAll('button');
  buttons.forEach((b) => (b.disabled = true));
  try {
    await fn();
  } catch (err) {
    toast(err.message, 'bad');
  } finally {
    buttons.forEach((b) => (b.disabled = false));
    await refresh().catch((e) => toast(e.message, 'bad'));
  }
}

$('#people').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-user]');
  if (!btn) return;
  current = btn.dataset.user;
  refresh();
});

$('#send-amount').addEventListener('input', updateFeeLine);

$('#send-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const form = e.currentTarget;
  busy(form, async () => {
    const cents = toCents($('#send-amount').value);
    if (!cents) throw new Error('Enter an amount like 12 or 12.50.');
    const body = {
      fromId: current,
      toId: $('#send-to').value,
      amount: cents.toString(),
      note: $('#send-note').value,
    };
    const k = key();
    if ($('#send-retry').checked) {
      // Fire the identical request twice at once, as a flaky network or a double click would.
      const results = await Promise.allSettled([
        api('/api/send', { method: 'POST', body, idempotencyKey: k }),
        api('/api/send', { method: 'POST', body, idempotencyKey: k }),
      ]);
      const failed = results.find((r) => r.status === 'rejected');
      if (failed) throw failed.reason;
      const replays = results.filter((r) => r.value.replayed).length;
      toast(
        `Two identical requests went out and ${money(cents)} moved once. The ledger replayed ${replays} of them.`,
        'good',
      );
    } else {
      await api('/api/send', { method: 'POST', body, idempotencyKey: k });
      toast(`Sent ${money(cents)} to ${nameOf(body.toId)}.`, 'good');
    }
    $('#send-amount').value = '';
    $('#send-note').value = '';
  });
});

async function topUp(cents) {
  await api('/api/topup', {
    method: 'POST',
    body: { userId: current, amount: cents.toString() },
    idempotencyKey: key(),
  });
  toast(`Added ${money(cents)} to ${nameOf(current)}'s wallet.`, 'good');
}

$('#topup-form').addEventListener('click', (e) => {
  const chip = e.target.closest('[data-amt]');
  if (!chip) return;
  busy(e.currentTarget, () => topUp(BigInt(chip.dataset.amt) * 100n));
});

$('#topup-form').addEventListener('submit', (e) => {
  e.preventDefault();
  busy(e.currentTarget, async () => {
    const cents = toCents($('#topup-amount').value);
    if (!cents) throw new Error('Enter an amount like 25 or 25.50.');
    await topUp(cents);
    $('#topup-amount').value = '';
  });
});

$('#activity').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-undo]');
  if (!btn) return;
  btn.disabled = true;
  busy(btn.closest('li'), async () => {
    await api(`/api/transactions/${btn.dataset.undo}/undo`, {
      method: 'POST',
      idempotencyKey: key(),
    });
    toast(
      'Undone. The ledger posted a mirror-image entry; the original stays in the history.',
      'good',
    );
  });
});

refresh().catch((e) => toast(e.message, 'bad'));
setInterval(() => {
  // Pick up changes made in another tab, unless someone is reading a journal entry.
  if (document.visibilityState === 'visible' && !document.querySelector('details[open]')) {
    refresh().catch(() => {});
  }
}, 5000);
