'use strict';

// Keep tracing out of ordinary benchmarks. Each interval brackets the same
// three-second SAMPLE. Only report counters, never event payloads or positions.
const assert = require('node:assert/strict');

async function traceGridSample(win, sample, index) {
  const probe = win.webContents.debugger;
  const names = new Map();
  const threads = new Map();
  let moves = 0;
  let moveCpu = 0;
  let complete;
  const finished = new Promise(resolve => { complete = resolve; });
  const onMessage = (_, method, params) => {
    if (method === 'Tracing.tracingComplete') {
      complete(params);
      return;
    }
    if (method !== 'Tracing.dataCollected') return;
    for (const event of params.value) {
      const { pid, tid, tts, tdur = 0, name, args } = event;
      const key = pid + ':' + tid;
      if (name === 'thread_name') names.set(key, args.name);
      if (name === 'HWNDMessageHandler::OnWndProc' && args?.chrome_window_handle_event_info?.message_id === 0x0200) {
        moves++;
        moveCpu += tdur;
      }
      if (!(tts > 0)) continue;
      // Events nest. Use the thread clock span instead of summing durations.
      const row = threads.get(key) || { pid, start: tts, end: tts };
      row.start = Math.min(row.start, tts);
      row.end = Math.max(row.end, tts + tdur);
      threads.set(key, row);
    }
  };
  probe.attach();
  probe.on('message', onMessage);
  try {
    await probe.sendCommand('Tracing.start', {
      transferMode: 'ReportEvents',
      traceConfig: { includedCategories: ['toplevel'], excludedCategories: ['*'] },
    });
    const snapshot = await sample(win, 'grid', 3000);
    await probe.sendCommand('Tracing.end');
    assert.ok(!(await finished).dataLossOccurred, 'Incomplete Grid trace');
    const roles = new Map(snapshot.processCpu.map(p => [p.pid, p.role]));
    const ms = us => Math.round(us / 10) / 100;
    const busiest = [...threads].map(([key, row]) => ({
      role: roles.get(row.pid), thread: names.get(key), cpuMs: ms(row.end - row.start),
    })).filter(r => r.role && r.cpuMs).sort((a, b) => b.cpuMs - a.cpuMs).slice(0, 8);
    assert.ok(busiest.length, 'Grid trace contained no thread clock samples');
    console.log('GRID_THREADS:' + JSON.stringify({
      index, cpu: snapshot.cpu, packets: snapshot.packets, busiest,
      ...(process.platform === 'win32' ? { moves, moveCpuMs: ms(moveCpu) } : {}),
    }));
  } finally {
    probe.removeListener('message', onMessage);
    if (probe.isAttached()) probe.detach();
  }
}

module.exports = traceGridSample;
