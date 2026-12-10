'use strict';

const element = id => document.getElementById(id);
const numbers = new Intl.NumberFormat('pt-BR');
const percent = new Intl.NumberFormat('pt-BR', { style: 'percent', maximumFractionDigits: 1 });
const dates = new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short', timeZone: 'UTC' });
const updateTime = new Intl.DateTimeFormat('pt-BR', {
  hour: '2-digit', minute: '2-digit', timeZone: 'America/Sao_Paulo'
});
const dateLabel = date => dates.format(new Date(date + 'T00:00:00Z'));
const countLabel = value => value === null ? '—' : numbers.format(value);
const rate = value => value === null ? '—' : percent.format(value);
const countFields = ['generalPageviews', 'pageviews', 'authorized', 'failed'];
let credential = '';
let data = null;
let pending;

function status(message, error = false) {
  element('status').textContent = message;
  element('status').toggleAttribute('data-error', error);
}

function render() {
  if (!data) return;
  const period = element('period').value;
  const summary = data.periods[period];
  for (const key of countFields) element(key).textContent = countLabel(summary[key]);
  element('estimatedRate').textContent = rate(summary.estimatedRate);
  element('as-of').textContent = `Atualizado às ${updateTime.format(new Date(data.generatedAt))} · horário de São Paulo`;
  const { enabled, since } = data.general;
  const collectionStatus = enabled ? 'Recebimento da contagem geral habilitado.' : 'Contagem geral desativada.';
  element('general-status').textContent = since
    ? `${collectionStatus} Primeira visualização geral registrada em ${dateLabel(since)}.`
    : collectionStatus;

  const count = { today: 1, last7: 7, last30: 30, total: 30 }[period];
  const days = data.daily.slice(0, count);
  element('daily-period').textContent = `${dateLabel(days.at(-1).date)} a ${dateLabel(days[0].date)}`;
  const max = Math.max(1, ...days.flatMap(day => [day.generalPageviews ?? 0, day.pageviews, day.authorized]));
  const chart = days.slice().reverse().map(day => {
    const group = document.createElement('div');
    group.className = 'bars';
    group.title = `${dateLabel(day.date)} · Gerais ${countLabel(day.generalPageviews)} · Consentidas ${day.pageviews} · Autorizações ${day.authorized}`;
    for (const [style, count] of [
      ['general-key', day.generalPageviews], ['consent-key', day.pageviews], ['authorization-key', day.authorized]
    ]) {
      const bar = document.createElement('span');
      bar.classList.add('bar', style);
      bar.style.setProperty('--height', ((count ?? 0) / max * 100) + '%');
      group.append(bar);
    }
    return group;
  });
  element('chart').style.setProperty('--days', days.length);
  element('chart').replaceChildren(...chart);

  const rows = days.map(day => {
    const row = document.createElement('tr');
    const heading = document.createElement('th');
    heading.scope = 'row';
    heading.textContent = dateLabel(day.date);
    row.append(heading);
    for (const value of [...countFields.map(field => countLabel(day[field])), rate(day.estimatedRate)]) {
      const cell = document.createElement('td');
      cell.textContent = value;
      row.append(cell);
    }
    return row;
  });
  element('days').replaceChildren(...rows);
}

function logout() {
  pending?.abort();
  pending = undefined;
  credential = '';
  data = null;
  element('access-token').value = '';
  element('access-form').querySelector('button').disabled = false;
  element('refresh').disabled = false;
  element('login').hidden = false;
  element('dashboard').hidden = true;
  element('logout').hidden = true;
  element('days').replaceChildren();
  element('chart').replaceChildren();
  for (const key of [...countFields, 'estimatedRate']) element(key).textContent = '—';
  element('general-status').textContent = '';
  status('');
}

async function load() {
  if (pending) return;
  const request = new AbortController();
  pending = request;
  const submit = element('access-form').querySelector('button');
  submit.disabled = true;
  element('refresh').disabled = true;
  status('Consultando métricas…');
  const timeout = setTimeout(() => request.abort(), 8000);
  try {
    const response = await fetch('/api/metricas', {
      headers: { Accept: 'application/json', Authorization: `Bearer ${credential}` },
      cache: 'no-store',
      redirect: 'error',
      signal: request.signal
    });
    if (pending !== request) return;
    if (response.status === 401) {
      logout();
      status('Credencial de acesso inválida.', true);
      element('access-token').focus();
      return;
    }
    if (!response.ok) throw new Error('Indisponível');
    const result = await response.json();
    if (pending !== request) return;
    data = result;
    const newLogin = element('dashboard').hidden;
    render();
    element('login').hidden = true;
    element('dashboard').hidden = false;
    element('logout').hidden = false;
    status(countFields.some(field => result.periods.total[field] > 0)
      ? '' : 'Nenhuma métrica registrada desde a ativação.');
    if (newLogin) element('period').focus();
  } catch {
    if (pending === request) status('Não foi possível consultar os dados. Tente novamente.', true);
  } finally {
    clearTimeout(timeout);
    if (pending === request) {
      pending = undefined;
      submit.disabled = false;
      element('refresh').disabled = false;
    }
  }
}

element('access-form').addEventListener('submit', event => {
  event.preventDefault();
  if (pending) return;
  credential = element('access-token').value.trim();
  element('access-token').value = '';
  void load();
});
element('period').addEventListener('change', render);
element('refresh').addEventListener('click', load);
element('logout').addEventListener('click', () => {
  logout();
  element('access-token').focus();
});
window.addEventListener('pagehide', logout);
