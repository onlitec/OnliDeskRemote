'use strict';

const state = {
  token: localStorage.getItem('onlidesk_token') || '',
  overview: null,
  tenants: [],
  devices: [],
  users: [],
  activeTab: 'dashboard',
};

const $ = (id) => document.getElementById(id);

function showToast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.remove('hidden');
  clearTimeout(showToast._tm);
  showToast._tm = setTimeout(() => t.classList.add('hidden'), 3000);
}

async function api(path, opts = {}) {
  const headers = { 'Content-Type': 'application/json', ...(opts.headers || {}) };
  if (state.token) headers.Authorization = `Bearer ${state.token}`;
  const res = await fetch(path, { ...opts, headers });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) {
    logout(true);
    throw new Error(data.error || 'Sessão expirada');
  }
  if (!res.ok) throw new Error(data.error || `Erro HTTP ${res.status}`);
  return data;
}

function escapeHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function logout(silent = false) {
  if (!silent && state.token) {
    fetch('/api/logout', {
      method: 'POST',
      headers: { Authorization: `Bearer ${state.token}` },
    }).catch(() => {});
  }
  state.token = '';
  localStorage.removeItem('onlidesk_token');
  $('app-view').classList.add('hidden');
  $('login-view').classList.remove('hidden');
}

async function loadAll() {
  const ov = await api('/api/admin/overview');
  state.overview = ov;

  $('sidebar-tenant').textContent = ov.user.tenant_name;
  $('user-name-label').textContent = ov.user.display_name || ov.user.username;
  $('user-role-label').textContent = ov.user.role;

  $('kpi-online').textContent = ov.stats.devices_online;
  $('kpi-total').textContent = `de ${ov.stats.devices_total} registrados`;
  $('kpi-tenants').textContent = ov.stats.tenants;
  $('kpi-users').textContent = ov.stats.users;
  $('kpi-audits').textContent = ov.stats.audit_events;

  $('srv-id').textContent = ov.server.id_server;
  $('srv-relay').textContent = ov.server.relay_server;
  $('srv-api').textContent = ov.server.api_server;
  $('srv-ws').textContent = `${ov.server.ws_id} · ${ov.server.ws_relay}`;
  $('srv-key').textContent = ov.server.public_key || '(não encontrada)';

  $('new-tenant-card').classList.toggle('hidden', ov.user.role !== 'superadmin');

  const [tenantsRes, devicesRes, auditsRes] = await Promise.all([
    api('/api/admin/tenants'),
    api('/api/admin/devices'),
    api('/api/admin/audits'),
  ]);
  state.tenants = tenantsRes.data || [];
  state.devices = devicesRes.data || [];

  if (ov.user.role === 'superadmin' || ov.user.role === 'tenant_admin') {
    const usersRes = await api('/api/admin/users');
    state.users = usersRes.data || [];
  } else {
    state.users = [];
  }

  renderTenants();
  renderDevices();
  renderUsers();
  renderAudits(auditsRes.connections || []);
  populateTenantSelects();
}

function populateTenantSelects() {
  const opts = state.tenants
    .map((t) => `<option value="${t.id}" data-code="${escapeHtml(t.code)}">${escapeHtml(t.name)} (${escapeHtml(t.code)})</option>`)
    .join('');
  $('u-tenant').innerHTML = opts;
  $('md-tenant').innerHTML = opts;
  $('inst-tenant').innerHTML = state.tenants
    .map((t) => `<option value="${escapeHtml(t.code)}">${escapeHtml(t.name)} (${escapeHtml(t.code)})</option>`)
    .join('');
}

function renderDevices() {
  const q = ($('device-search').value || '').trim().toLowerCase();
  const filtered = state.devices.filter((d) => {
    if (!q) return true;
    return [d.id, d.alias, d.hostname, d.username, d.tenant_name, d.tenant_code]
      .join(' ')
      .toLowerCase()
      .includes(q);
  });

  $('devices-tbody').innerHTML = filtered.length
    ? filtered
        .map(
          (d) => `<tr>
          <td><span class="badge ${d.online ? 'badge-online' : 'badge-offline'}">${d.online ? 'Online' : 'Offline'}</span></td>
          <td><code>${escapeHtml(d.id)}</code></td>
          <td>${d.alias ? `<strong>${escapeHtml(d.alias)}</strong>` : '<span class="muted">—</span>'}</td>
          <td>${escapeHtml(d.hostname || '—')}<div class="muted xs">${escapeHtml(d.username || '')}</div></td>
          <td>${escapeHtml(d.os || '—')}</td>
          <td>${escapeHtml(d.tenant_name)}</td>
          <td class="muted xs">${escapeHtml(d.last_seen_at || '—')}</td>
          <td>
            <button class="btn-secondary sm" data-action="copy-id" data-id="${escapeHtml(d.id)}">Copiar ID</button>
            <button class="btn-secondary sm" data-action="edit-device" data-id="${escapeHtml(d.id)}">Editar</button>
          </td>
        </tr>`
        )
        .join('')
    : '<tr><td colspan="8" class="muted">Nenhum dispositivo encontrado.</td></tr>';
}

function renderTenants() {
  const isSuper = state.overview?.user?.role === 'superadmin';
  $('tenants-tbody').innerHTML = state.tenants
    .map(
      (t) => `<tr>
      <td><code>${escapeHtml(t.code)}</code></td>
      <td><strong>${escapeHtml(t.name)}</strong></td>
      <td><code>@${escapeHtml(t.domain_alias)}</code></td>
      <td>${t.device_count}</td>
      <td>${t.user_count}</td>
      <td>${t.watch_enabled ? 'Ativo' : 'Opcional'}</td>
      <td>
        ${
          isSuper && t.code !== 'onlitec'
            ? `<button class="btn-danger" data-action="del-tenant" data-id="${t.id}">Remover</button>`
            : '<span class="muted xs">Padrão</span>'
        }
      </td>
    </tr>`
    )
    .join('');
}

function renderUsers() {
  $('users-tbody').innerHTML = state.users.length
    ? state.users
        .map(
          (u) => `<tr>
        <td><strong>${escapeHtml(u.username)}</strong></td>
        <td>${escapeHtml(u.display_name)}</td>
        <td>${escapeHtml(u.email || '—')}</td>
        <td>${escapeHtml(u.tenant_name)}</td>
        <td><span class="badge badge-role">${escapeHtml(u.role)}</span></td>
        <td>
          ${
            u.id !== state.overview?.user?.id
              ? `<button class="btn-danger" data-action="del-user" data-id="${u.id}">Remover</button>`
              : '<span class="muted xs">Atual</span>'
          }
        </td>
      </tr>`
        )
        .join('')
    : '<tr><td colspan="6" class="muted">Sem permissão ou nenhum usuário.</td></tr>';
}

function renderAudits(conns) {
  $('audits-tbody').innerHTML = conns.length
    ? conns
        .map(
          (a) => `<tr>
        <td class="muted xs">${escapeHtml(a.created_at)}</td>
        <td><code>${escapeHtml(a.peer_id)}</code></td>
        <td><code>${escapeHtml(a.initiated_by || '—')}</code></td>
        <td>${escapeHtml(a.action)}</td>
        <td>${escapeHtml(a.ip)}</td>
      </tr>`
        )
        .join('')
    : '<tr><td colspan="5" class="muted">Nenhuma conexão auditada ainda.</td></tr>';
}

function switchTab(tab) {
  state.activeTab = tab;
  document.querySelectorAll('.nav-item').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
  document.querySelectorAll('.tab-panel').forEach((p) => p.classList.toggle('hidden', p.id !== `tab-${tab}`));
  const titles = {
    dashboard: 'Dashboard',
    devices: 'Dispositivos & Aliases',
    tenants: 'Empresas (Tenants)',
    users: 'Usuários & RBAC',
    audits: 'Auditoria de Sessões',
    installer: 'Gerador White-Label / Instalador',
  };
  $('page-title').textContent = titles[tab] || 'OnliDesk';
}

function openDeviceModal(id) {
  const d = state.devices.find((x) => x.id === id);
  if (!d) return;
  $('md-id').textContent = d.id;
  $('md-id-input').value = d.id;
  $('md-alias').value = d.alias || '';
  $('md-hostname').value = d.hostname || '';
  $('md-tenant').value = String(d.tenant_id);
  $('md-note').value = d.note || '';
  $('device-modal').classList.remove('hidden');
}

// Event bindings
$('login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('login-error').classList.add('hidden');
  try {
    const res = await fetch('/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: $('login-user').value.trim(),
        password: $('login-pass').value,
      }),
    });
    const data = await res.json();
    if (!res.ok || data.error) throw new Error(data.error || 'Falha no login');
    state.token = data.access_token;
    localStorage.setItem('onlidesk_token', state.token);
    $('login-view').classList.add('hidden');
    $('app-view').classList.remove('hidden');
    await loadAll();
  } catch (err) {
    $('login-error').textContent = err.message;
    $('login-error').classList.remove('hidden');
  }
});

$('btn-logout').addEventListener('click', () => logout(false));
$('btn-refresh').addEventListener('click', () => loadAll().then(() => showToast('Atualizado!')));
$('device-search').addEventListener('input', renderDevices);

document.querySelectorAll('.nav-item').forEach((btn) => {
  btn.addEventListener('click', () => switchTab(btn.dataset.tab));
});

$('btn-copy-key').addEventListener('click', () => {
  navigator.clipboard.writeText($('srv-key').textContent);
  showToast('Chave pública copiada!');
});

$('tenant-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await api('/api/admin/tenants', {
      method: 'POST',
      body: JSON.stringify({
        code: $('t-code').value,
        name: $('t-name').value,
        domain_alias: $('t-alias').value,
        watch_enabled: $('t-watch').checked,
      }),
    });
    e.target.reset();
    await loadAll();
    showToast('Tenant criado com sucesso!');
  } catch (err) {
    showToast(err.message);
  }
});

$('user-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await api('/api/admin/users', {
      method: 'POST',
      body: JSON.stringify({
        tenant_id: Number($('u-tenant').value),
        username: $('u-username').value,
        display_name: $('u-display').value,
        email: $('u-email').value,
        password: $('u-pass').value,
        role: $('u-role').value,
      }),
    });
    e.target.reset();
    await loadAll();
    showToast('Usuário criado!');
  } catch (err) {
    showToast(err.message);
  }
});

$('device-edit-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const id = $('md-id-input').value;
    await api(`/api/admin/devices/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify({
        alias: $('md-alias').value,
        hostname: $('md-hostname').value,
        tenant_id: Number($('md-tenant').value),
        note: $('md-note').value,
      }),
    });
    $('device-modal').classList.add('hidden');
    await loadAll();
    showToast('Dispositivo atualizado e sincronizado no catálogo!');
  } catch (err) {
    showToast(err.message);
  }
});

$('md-cancel').addEventListener('click', () => $('device-modal').classList.add('hidden'));

document.body.addEventListener('click', async (e) => {
  const btn = e.target.closest('button[data-action]');
  if (!btn) return;
  const { action, id } = btn.dataset;
  if (action === 'copy-id') {
    navigator.clipboard.writeText(id);
    showToast(`ID ${id} copiado!`);
  } else if (action === 'edit-device') {
    openDeviceModal(id);
  } else if (action === 'del-tenant') {
    if (!confirm('Remover esta empresa e seus dados?')) return;
    try {
      await api(`/api/admin/tenants/${id}`, { method: 'DELETE' });
      await loadAll();
      showToast('Tenant removido.');
    } catch (err) {
      showToast(err.message);
    }
  } else if (action === 'del-user') {
    if (!confirm('Remover este usuário?')) return;
    try {
      await api(`/api/admin/users/${id}`, { method: 'DELETE' });
      await loadAll();
      showToast('Usuário removido.');
    } catch (err) {
      showToast(err.message);
    }
  }
});

$('btn-gen-installer').addEventListener('click', async () => {
  const code = $('inst-tenant').value;
  try {
    const data = await api(`/api/admin/installer/${encodeURIComponent(code)}`);
    $('inst-ps').textContent = data.psCommand;
    $('inst-toml').textContent = data.toml;
    $('installer-output').classList.remove('hidden');
  } catch (err) {
    showToast(err.message);
  }
});

$('btn-copy-ps').addEventListener('click', () => {
  navigator.clipboard.writeText($('inst-ps').textContent);
  showToast('Comando PowerShell copiado!');
});
$('btn-copy-toml').addEventListener('click', () => {
  navigator.clipboard.writeText($('inst-toml').textContent);
  showToast('OnliDesk2.toml copiado!');
});

// Boot
if (state.token) {
  $('login-view').classList.add('hidden');
  $('app-view').classList.remove('hidden');
  loadAll().catch(() => logout(true));
}
