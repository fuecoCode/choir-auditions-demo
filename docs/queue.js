const numberInput = document.querySelector('#number-input');
const numberEditor = document.querySelector('#number-editor');
const numberDisplay = document.querySelector('#my-number');
const statusDisplay = document.querySelector('#queue-status');
const stages = ['interview', 'audition'];
let snapshot = null;
let polling = false;
let own = parseNumber(new URLSearchParams(location.search).get('number'));

function parseNumber(value) {
  return value && /^[0-9]{1,9}$/.test(value) && Number(value) > 0 ? Number(value) : null;
}

function format(value, empty = '—') {
  return value == null ? empty : String(value).padStart(2, '0') + ' 號';
}

function setText(node, value) {
  if (node.textContent !== value) node.textContent = value;
}

function render() {
  setText(numberDisplay, format(own));
  for (const stage of stages) {
    const queue = snapshot?.[stage];
    setText(document.getElementById(stage + '-current'), format(queue?.current, queue ? '尚未叫號' : '—'));
    setText(document.getElementById(stage + '-next'), format(queue?.next, queue ? '尚未安排' : '—'));
    const note = document.getElementById(stage + '-note');
    const text = own == null || !queue ? '' :
      queue.current === own ? '輪到您了，請前往報到。' :
      queue.next === own ? '下一位是您，請準備。' : '';
    note.hidden = !text;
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
    numberInput.setCustomValidity('請輸入大於零的應試編號。');
    numberInput.reportValidity();
    return;
  }
  own = entered;
  const url = new URL(location.href);
  url.searchParams.set('number', own);
  history.replaceState(null, '', url);
  numberEditor.open = false;
  render();
};

async function refresh() {
  if (polling) return;
  polling = true;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 4500);
  try {
    const response = await demoFetch('/api/queue', { signal: controller.signal });
    if (!response.ok) throw new Error();
    snapshot = await response.json();
    render();
    setText(statusDisplay, '叫號資訊每 5 秒更新。');
  } catch {
    setText(statusDisplay, snapshot ? '暫時無法更新，畫面保留上次取得的號碼。' : '暫時無法取得叫號資訊，正在重試。');
  } finally {
    clearTimeout(timeout);
    polling = false;
  }
}

render();
refresh();
setInterval(refresh, 5000);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) refresh();
});
