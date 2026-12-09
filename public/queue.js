const numberInput = document.querySelector('#number-input');
const numberEditor = document.querySelector('#number-editor');
const numberDisplay = document.querySelector('#my-number');
const statusDisplay = document.querySelector('#queue-status');
const applicantQueue = /\/applicant\/queue\/?$/.test(location.pathname);
const projection = !applicantQueue && new URLSearchParams(location.search).get('view') === 'display';
document.querySelector('#queue-display-link').hidden = applicantQueue || projection;
if (projection) {
  document.body.classList.add('queue-projection');
  document.querySelector('#ticket-panel').hidden = true;
  document.querySelector('.site-nav').hidden = true;
}
const stages = ['interview', 'audition'];
let snapshot = null;
let updatedAt = null;
let updateFailed = false;
let polling = false;
let own = null;
let cancelled = false;
let applicantEvent = null;
let publicEvent = null;
let vibrationEnabled = false;
const attention = new Map();
const vibration = document.querySelector('#queue-vibration');
if (applicantQueue && typeof navigator.vibrate === 'function') {
  vibration.hidden = false;
  vibration.onclick = () => {
    vibrationEnabled = !vibrationEnabled;
    vibration.setAttribute('aria-pressed', String(vibrationEnabled));
    if (vibrationEnabled) navigator.vibrate(100);
  };
}
if (applicantQueue) {
  document.querySelector('.brand').href = '/applicant/';
  numberEditor.hidden = true;
  document.querySelector('#queue-current-link').href = location.pathname;
} else if (!projection) {
  own = parseNumber(new URLSearchParams(location.search).get('number'));
  try {
    publicEvent = localStorage.getItem('choir-queue-display-event');
    own ??= parseNumber(localStorage.getItem('choir-queue-display-number'));
  } catch {}
}

function parseNumber(value) {
  return value && /^[0-9]{1,9}$/.test(value) && Number(value) > 0 ? Number(value) : null;
}

function format(value, empty = '—') {
  return value == null ? empty : String(value).padStart(2, '0') + ' 號';
}

function setText(node, value) {
  if (node.textContent !== value) node.textContent = value;
}

function renderFreshness() {
  if (!updatedAt) {
    setText(statusDisplay, updateFailed ? '暫時無法取得叫號資訊，正在重試。' : '正在取得叫號資訊…');
  } else if (updateFailed || Date.now() - updatedAt.getTime() >= 15000) {
    setText(statusDisplay, '叫號資訊可能已過期 · 最後更新 ' + updatedAt.toLocaleTimeString('zh-TW'));
  } else {
    setText(statusDisplay, '最後更新 ' + updatedAt.toLocaleTimeString('zh-TW'));
  }
  statusDisplay.classList.toggle('is-error', updateFailed || Boolean(updatedAt && Date.now() - updatedAt >= 15000));
}

function renderWaiting(stage, queue, waiting) {
  const list = document.getElementById(stage + '-waiting');
  const empty = document.getElementById(stage + '-empty');
  const key = waiting.join(',') + '|' + (own ?? '');
  if (list.dataset.numbers !== key) {
    list.replaceChildren(...waiting.map(number => {
      const item = document.createElement('li');
      item.textContent = format(number);
      if (!cancelled && own != null && number === own) item.classList.add('is-self');
      return item;
    }));
    list.dataset.numbers = key;
  }
  list.hidden = !waiting.length;
  empty.hidden = Boolean(waiting.length);
  setText(empty, queue ? '目前沒有候位人員。' : '—');
}

function render() {
  const event = document.querySelector('#queue-event');
  setText(event, snapshot?.event?.name ?? '');
  event.hidden = !event.textContent;
  document.querySelector('#ticket-panel')?.classList.toggle('is-cancelled', cancelled);
  setText(numberDisplay, cancelled ? '已取消面試' : format(own, applicantQueue ? '尚未報到' : '—'));
  for (const stage of stages) {
    const queue = snapshot?.[stage];
    const current = document.getElementById(stage + '-current');
    const called = !cancelled && own != null && queue?.current === own;
    setText(current, format(queue?.current, queue ? '尚未叫號' : '—') + (called ? ' · 輪到您了' : ''));
    current.closest('.queue-card').classList.toggle('is-called', called);
    const waiting = queue?.waiting ?? (queue?.next != null ? [queue.next] : []);
    renderWaiting(stage, queue, waiting);
    const position = waiting.indexOf(own) + 1;
    const next = !cancelled && !called && position === 1;
    current.closest('.queue-card').classList.toggle('is-next', next);
    const attentionState = called ? 'called' : next ? 'next' : '';
    if (queue && attentionState && attention.get(stage) !== attentionState && vibrationEnabled) {
      navigator.vibrate(called ? [180, 100, 180] : 180);
    }
    if (queue) attention.set(stage, attentionState);
    const note = document.getElementById(stage + '-note');
    const text = cancelled || own == null || !queue ? '' :
      called ? '輪到您了，請前往' + (stage === 'interview' ? '面試' : '試唱') + '區。' :
      next ? '下一位是您，請準備。' :
      position ? '您目前預計排在第 ' + position + ' 位。' : '';
    note.classList.toggle('is-called', called);
    note.classList.toggle('is-next', next);
    setText(note, text);
  }
}

if (own != null) {
  numberInput.value = String(own);
  numberEditor.open = false;
}
numberInput.oninput = () => numberInput.setCustomValidity('');
document.querySelector('#number-form').onsubmit = event => {
  event.preventDefault();
  const entered = parseNumber(numberInput.value);
  if (entered == null) {
    numberInput.setCustomValidity('請輸入大於零的叫號號碼。');
    numberInput.reportValidity();
    return;
  }
  own = entered;
  try { localStorage.setItem('choir-queue-display-number', String(own)); } catch {}
  const url = new URL(location.href);
  url.searchParams.set('number', own);
  history.replaceState(null, '', url);
  numberEditor.open = false;
  render();
};

async function useApplicantSession(signal) {
  const login = document.querySelector('#queue-login-link').href;
  try {
    const token = sessionStorage.getItem('choir-applicant-session');
    if (!token) {
      location.replace(login);
      return false;
    }
    const response = await fetch('/api/applicant-session', {
      headers: { Authorization: 'Bearer ' + token }, cache: 'no-store', signal,
    });
    if (response.status === 401) {
      sessionStorage.removeItem('choir-applicant-session');
      location.replace(login);
      return false;
    }
    if (!response.ok) throw new Error();
    const { queueNumber, cancelled: isCancelled, event } = await response.json();
    own = queueNumber ?? null;
    cancelled = Boolean(isCancelled);
    applicantEvent = event?.id ?? null;
    return true;
  } catch {
    throw new Error('無法確認登入狀態');
  }
}

async function refresh() {
  if (polling) return;
  polling = true;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 4500);
  try {
    if (applicantQueue && !await useApplicantSession(controller.signal)) return;
    const response = await fetch('/api/queue', { signal: controller.signal });
    if (!response.ok) throw new Error();
    const latest = await response.json();
    if (applicantQueue && (latest.event?.id ?? null) !== applicantEvent) {
      snapshot = null;
      updatedAt = null;
      own = null;
      render();
      setText(statusDisplay, '場次已切換，正在確認登入狀態。');
      return;
    }
    if (!applicantQueue && !projection && latest.event) {
      if (publicEvent && publicEvent !== latest.event.id) {
        own = null;
        numberInput.value = '';
        numberEditor.open = true;
        const url = new URL(location.href);
        url.searchParams.delete('number');
        history.replaceState(null, '', url);
        try { localStorage.removeItem('choir-queue-display-number'); } catch {}
      }
      publicEvent = latest.event.id;
      try { localStorage.setItem('choir-queue-display-event', publicEvent); } catch {}
    }
    snapshot = latest;
    render();
    updatedAt = new Date();
    updateFailed = false;
    renderFreshness();
  } catch {
    updateFailed = true;
    renderFreshness();
  } finally {
    clearTimeout(timeout);
    polling = false;
  }
}

function startQueue() {
  render();
  refresh();
  setInterval(refresh, 5000);
  setInterval(renderFreshness, 1000);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) refresh();
  });
}

startQueue();
window.addEventListener('pageshow', event => {
  if (event.persisted) location.reload();
});
