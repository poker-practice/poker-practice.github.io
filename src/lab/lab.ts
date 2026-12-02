// The lab page (/lab/): device checks for the bot engine before it's built
// on them. The log is kept in localStorage so it survives a relaunch (the
// saved-files check is run after killing and reopening the app).
import type { LabCommand, LabReply } from './protocol';

const logEl = document.getElementById('log')!;
const KEY = 'poker-lab-log';

function log(line: string) {
  logEl.textContent += line + '\n';
  localStorage.setItem(KEY, logEl.textContent ?? '');
}

const mb = (n: number | undefined) => (n === undefined ? '?' : `${(n / (1 << 20)).toFixed(0)} MB`);

async function storage(label: string) {
  const persisted = await navigator.storage?.persisted?.().catch(() => undefined);
  const est = await navigator.storage?.estimate?.().catch(() => undefined);
  log(`${label}: persisted ${persisted}, used ${mb(est?.usage)} of quota ${mb(est?.quota)}`);
}

async function header() {
  const nav = navigator as Navigator & { standalone?: boolean };
  if (logEl.textContent) log('--- reopened ---');
  log(`${new Date().toLocaleString()}`);
  log(`${navigator.userAgent}`);
  log(`installed app ${nav.standalone === true}, cores ${navigator.hardwareConcurrency}, OPFS ${typeof navigator.storage?.getDirectory === 'function'}, wake lock ${'wakeLock' in navigator}`);
  await storage('storage');
}

logEl.textContent = localStorage.getItem(KEY) ?? '';
void header();

const worker = new Worker(new URL('./lab.worker.ts', import.meta.url), { type: 'module' });
const buttons: Record<LabCommand, HTMLButtonElement> = {
  solve: document.getElementById('solve') as HTMLButtonElement,
  write: document.getElementById('write') as HTMLButtonElement,
  verify: document.getElementById('verify') as HTMLButtonElement,
  delete: document.getElementById('delete') as HTMLButtonElement,
};
const busy = (on: boolean) => Object.values(buttons).forEach((b) => (b.disabled = on));

worker.onmessage = (e: MessageEvent<LabReply>) => {
  const m = e.data;
  if ('log' in m) {
    log(m.log);
  } else {
    busy(false);
    if (m.done !== 'solve') void storage('storage');
  }
};
worker.onerror = (e) => {
  log(`worker error: ${e.message}`);
  busy(false);
};

for (const [cmd, b] of Object.entries(buttons) as [LabCommand, HTMLButtonElement][]) {
  b.onclick = () => {
    busy(true);
    log(`> ${b.textContent}`);
    worker.postMessage({ cmd });
  };
}

document.getElementById('persist')!.onclick = async () => {
  try {
    log(`persist() granted: ${await navigator.storage.persist()}`);
  } catch (err) {
    log(`persist() failed: ${err}`);
  }
};

document.getElementById('wake')!.onclick = async () => {
  try {
    const lock = await navigator.wakeLock.request('screen');
    log('wake lock held for 10 s');
    setTimeout(() => void lock.release(), 10000);
  } catch (err) {
    log(`wake lock failed: ${err}`);
  }
};

document.getElementById('copy')!.onclick = async () => {
  try {
    await navigator.clipboard.writeText(logEl.textContent ?? '');
    log('(copied)');
  } catch (err) {
    log(`copy failed: ${err}; select the text and copy it instead`);
  }
};

document.getElementById('clear')!.onclick = () => {
  logEl.textContent = '';
  localStorage.removeItem(KEY);
  void header();
};
